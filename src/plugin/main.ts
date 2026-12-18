import {
  App,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  debounce,
  requestUrl,
  type TAbstractFile,
} from 'obsidian';
import { AUTH_PROTOCOL_ACTION, AccessTokenSource, loginUrl, tokenFromAuthLink } from './auth.js';
import { syncOnce, type SyncSummary } from './engine.js';
import { AdapterLocalVault } from './local-vault.js';
import { UnauthorizedError } from './ports.js';
import { HttpRemote } from './remote.js';
import { Scheduler } from './scheduler.js';
import { AdapterSyncState } from './sync-state.js';

interface PluginData {
  serverUrl: string;
  syncConfigFolder: boolean;
  token?: string;
}

const DEFAULT_DATA: PluginData = { serverUrl: '', syncConfigFolder: false };
const VAULT_EVENT_DEBOUNCE_MS = 5000;

function describe(summary: SyncSummary): string {
  const parts = [
    ['pushed', summary.pushed],
    ['pulled', summary.pulled],
    ['deleted remotely', summary.deletedRemote],
    ['deleted locally', summary.deletedLocal],
    ['conflicts', summary.conflicts],
  ] as const;
  const changed = parts.filter(([, count]) => count > 0).map(([label, count]) => `${count} ${label}`);
  return changed.length === 0 ? 'up to date' : changed.join(', ');
}

export default class CfSyncPlugin extends Plugin {
  data: PluginData = { ...DEFAULT_DATA };
  tokens!: AccessTokenSource;
  private state!: AdapterSyncState;
  private scheduler!: Scheduler;
  private statusBar: HTMLElement | undefined;
  private settingTab!: CfSyncSettingTab;
  private manualRequested = false;

  override async onload(): Promise<void> {
    this.data = { ...DEFAULT_DATA, ...((await this.loadData()) as Partial<PluginData> | null) };
    this.tokens = new AccessTokenSource(
      this.data.token,
      async (token) => {
        this.data.token = token;
        await this.saveData(this.data);
      },
      () => new Notice('CF Sync: the sync server needs a new login. Open the CF Sync settings and press "Log in".'),
    );

    const { adapter, configDir } = this.app.vault;
    this.state = new AdapterSyncState(adapter, configDir, this.manifest.id);
    const vault = new AdapterLocalVault({
      adapter,
      configDir,
      pluginId: this.manifest.id,
      syncConfigFolder: () => this.data.syncConfigFolder,
    });
    const remote = new HttpRemote({
      serverUrl: () => this.data.serverUrl,
      tokenSource: this.tokens,
      requestUrl: (request) => requestUrl(request),
    });
    this.scheduler = new Scheduler(() =>
      this.runSync(() => syncOnce({ vault, remote, state: this.state, now: () => new Date() })),
    );

    this.statusBar = this.addStatusBarItem();
    this.statusBar.setText('CF Sync: not synced yet');

    this.settingTab = new CfSyncSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);
    this.addCommand({ id: 'sync-now', name: 'Sync now', callback: () => this.syncNow() });

    this.registerObsidianProtocolHandler(AUTH_PROTOCOL_ACTION, async (params) => {
      const jwt = tokenFromAuthLink(params);
      if (jwt === undefined) {
        new Notice('CF Sync: the login link carried no token.');
        return;
      }
      await this.tokens.store(jwt);
      this.settingTab.display();
      new Notice('CF Sync: logged in.');
      void this.scheduler.trigger();
    });

    this.app.workspace.onLayoutReady(() => {
      const onVaultChange = debounce(() => void this.scheduler.trigger(), VAULT_EVENT_DEBOUNCE_MS, true);
      const listen = (file: TAbstractFile): void => {
        if (!file.path.startsWith(`${configDir}/plugins/${this.manifest.id}/`)) onVaultChange();
      };
      this.registerEvent(this.app.vault.on('modify', listen));
      this.registerEvent(this.app.vault.on('create', listen));
      this.registerEvent(this.app.vault.on('delete', listen));
      this.registerEvent(this.app.vault.on('rename', listen));
      this.registerDomEvent(document, 'visibilitychange', () => {
        if (document.visibilityState === 'visible') void this.scheduler.trigger();
      });
      void this.scheduler.trigger();
    });
  }

  syncNow(): Promise<void> {
    this.manualRequested = true;
    return this.scheduler.trigger();
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.data);
  }

  /** Re-read the whole remote history next run, so files synced while excluded are seen. */
  async resetCursor(): Promise<void> {
    const snapshot = await this.state.load();
    await this.state.save({ ...snapshot, cursor: 0 });
  }

  private async runSync(sync: () => Promise<SyncSummary>): Promise<void> {
    const manual = this.manualRequested;
    this.manualRequested = false;
    const time = new Date().toLocaleTimeString();
    if (this.data.serverUrl.trim() === '') {
      if (manual) new Notice('CF Sync: set the server URL in the settings first.');
      return;
    }
    try {
      const summary = await sync();
      this.statusBar?.setText(`CF Sync: ${describe(summary)} (${time})`);
      this.report(summary, manual);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof UnauthorizedError) {
        this.statusBar?.setText(`CF Sync: login required (${time})`);
        if (manual) new Notice('CF Sync: log in again from the settings.');
        return;
      }
      this.statusBar?.setText(`CF Sync: failed (${time})`);
      new Notice(`CF Sync failed: ${message}`);
    }
  }

  private report(summary: SyncSummary, manual: boolean): void {
    const lines: string[] = [];
    if (summary.tooLarge.length > 0) {
      lines.push(`Skipped files over 25 MB: ${summary.tooLarge.join(', ')}`);
    }
    for (const group of summary.collisions) {
      lines.push(`Not synced, names differ only in case: ${group.join(', ')}`);
    }
    if (summary.invalidNames.length > 0) {
      lines.push(`Not synced, unsupported names: ${summary.invalidNames.join(', ')}`);
    }
    for (const { path, message } of summary.errors) lines.push(`${path}: ${message}`);
    if (summary.conflicts > 0) {
      lines.push(`${summary.conflicts} conflict(s): your version was kept as a .conflict- copy`);
    }
    if (lines.length > 0) new Notice(`CF Sync\n${lines.join('\n')}`, 10000);
    else if (manual) new Notice(`CF Sync: ${describe(summary)}`);
  }
}

class CfSyncSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: CfSyncPlugin,
  ) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl, plugin } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName('Server URL')
      .setDesc('The origin of your sync Worker, e.g. https://sync.example.com')
      .addText((text) =>
        text
          .setPlaceholder('https://sync.example.com')
          .setValue(plugin.data.serverUrl)
          .onChange(async (value) => {
            plugin.data.serverUrl = value.trim();
            await plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName('Log in')
      .setDesc(plugin.tokens.loggedIn ? 'Logged in.' : 'Not logged in.')
      .addButton((button) =>
        button.setButtonText('Log in').onClick(() => {
          if (plugin.data.serverUrl === '') {
            new Notice('CF Sync: set the server URL first.');
            return;
          }
          window.open(loginUrl(plugin.data.serverUrl, this.app.vault.getName()));
        }),
      );

    new Setting(containerEl)
      .setName('Sync config folder')
      .setDesc(`Also sync ${this.app.vault.configDir}/ (this plugin's own folder is never synced).`)
      .addToggle((toggle) =>
        toggle.setValue(plugin.data.syncConfigFolder).onChange(async (value) => {
          plugin.data.syncConfigFolder = value;
          await plugin.saveSettings();
          if (value) await plugin.resetCursor();
        }),
      );

    new Setting(containerEl)
      .setName('Sync now')
      .addButton((button) => button.setButtonText('Sync now').onClick(() => void plugin.syncNow()));
  }
}
