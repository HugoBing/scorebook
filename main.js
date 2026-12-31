const { Plugin, ItemView, Notice, PluginSettingTab, Setting, TFile, TFolder, setIcon } = require('obsidian');

const VIEW_TYPE = 'rating-view';
const MARKERS = {
  summary: [/<!-- rating-summary:start -->/, /<!-- rating-summary:start -->[\s\S]*?<!-- rating-summary:end -->/],
  entries: ['<!-- rating-entries:start -->', '<!-- rating-entries:end -->'],
  waves: ['<!-- rating-waves:start -->', '<!-- rating-waves:end -->'],
};

class RatingView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.scorePending = false;
  }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return '评分面板'; }
  getIcon() { return 'star'; }

  async onOpen() {
    const el = this.contentEl;
    el.empty();
    el.addClass('rating-view');

    const header = el.createDiv({ cls: 'rating-view-header' });
    header.createEl('h2', { text: '评分面板' });
    const actions = header.createDiv({ cls: 'rating-view-header-actions' });

    const addBtn = (label, icon, onClick) => {
      const btn = actions.createEl('button', {
        cls: 'clickable-icon rating-settings-button',
        attr: { 'aria-label': label, title: label },
      });
      setIcon(btn, icon);
      btn.addEventListener('click', onClick);
      return btn;
    };

    this.analyticsButton = addBtn('展开评分数据看板', 'bar-chart-3', () =>
      this.setAnalyticsVisible(this.analyticsPanelEl.classList.contains('is-hidden'))
    );
    this.analyticsButton.setAttribute('aria-expanded', 'false');

    addBtn('刷新', 'refresh-cw', () => this.refreshAll(true));
    addBtn('评分设置', 'settings', () => {
      this.app.setting.open();
      this.app.setting.openTabById(this.plugin.manifest.id);
    });

    this.currentAvgTextEl = el.createDiv({ cls: 'rating-current' }).createDiv({ cls: 'rating-current-text' });

    this.analyticsPanelEl = el.createDiv({ cls: 'rating-analytics-panel is-hidden' });
    this.analyticsPanelEl.createEl('h3', { text: '评分数据看板' });
    this.analyticsBodyEl = this.analyticsPanelEl.createDiv({ cls: 'rating-analytics-body' });

    this.setupEl = el.createDiv({ cls: 'rating-session-setup' });
    this.setupEl.createEl('label', { text: '本轮评分总数（可留空）', cls: 'rating-session-label', attr: { for: 'rating-session-total' } });
    this.totalInputEl = this.setupEl.createEl('input', {
      type: 'number',
      cls: 'rating-session-total',
      attr: { id: 'rating-session-total', min: '1', step: '1', placeholder: '不限' },
    });
    this.totalInputEl.addEventListener('keydown', (e) => e.key === 'Enter' && this.startSession());
    const startBtn = this.setupEl.createEl('button', { text: '开始评分', cls: 'rating-session-button' });
    startBtn.addEventListener('click', () => this.startSession());
    this.setupErrorEl = this.setupEl.createDiv({ cls: 'rating-session-error' });

    this.progressEl = el.createDiv({ cls: 'rating-session-progress is-hidden' });
    this.progressTextEl = this.progressEl.createDiv({ cls: 'rating-session-progress-text' });
    this.roundAverageEl = this.progressEl.createDiv({ cls: 'rating-session-average' });
    const track = this.progressEl.createDiv({ cls: 'rating-progress-track', attr: { role: 'progressbar', 'aria-label': '本轮评分进度' } });
    this.progressBarEl = track.createDiv({ cls: 'rating-progress-bar' });
    this.sessionActionEl = this.progressEl.createEl('button', { text: '结束本轮', cls: 'rating-session-button' });
    this.sessionActionEl.addEventListener('click', () => this.endSession());

    const optionsEl = el.createDiv({ cls: 'rating-options' });
    const desc = this.plugin.settings.descriptions || {};
    for (let i = 5; i >= 1; i--) {
      const opt = optionsEl.createDiv({ cls: `rating-option rating-option-${i}`, attr: { role: 'button', tabindex: '0' } });
      opt.createDiv({ cls: 'rating-option-score', text: `${i} 分` });
      opt.createDiv({ cls: 'rating-option-description', text: desc[i] || '' });
      opt.addEventListener('click', () => this.handleScore(i));
      opt.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          this.handleScore(i);
        }
      });
    }

    await this.refreshCurrentDisplay();
    this.renderSessionState();
    if (this.plugin.settings.ratingSession) {
      this.roundAverageEl.setText(this.plugin.settings.ratingSession.count > 0 ? '本轮平均分：读取中…' : '本轮平均分：尚无评分');
      await this.refreshRoundAverage();
    }
  }

  async refreshAll(notifyOnError = false) {
    try {
      await this.refreshCurrentDisplay();
      await this.refreshRoundAverage();
      if (!this.analyticsPanelEl.classList.contains('is-hidden')) await this.refreshAnalyticsPanel();
    } catch (e) {
      console.error('[RatingPlugin] 刷新失败', e);
      if (notifyOnError) new Notice('刷新失败：' + e.message);
    }
  }

  async setAnalyticsVisible(visible) {
    if (!this.analyticsPanelEl) return;
    this.analyticsPanelEl.classList.toggle('is-hidden', !visible);
    this.analyticsButton.setAttribute('aria-expanded', String(visible));
    const label = `${visible ? '收起' : '展开'}评分数据看板`;
    this.analyticsButton.setAttribute('aria-label', label);
    this.analyticsButton.setAttribute('title', label);
    if (visible) await this.refreshAnalyticsPanel();
  }

  async refreshAnalyticsPanel() {
    const body = this.analyticsBodyEl;
    body.empty();
    const groupName = this.plugin.settings.roundGroupName;
    if (!groupName) return body.createDiv({ text: '请先在插件设置中选择或创建项目。' });

    try {
      const data = await this.plugin.getAnalytics(groupName);
      body.createDiv({ cls: 'rating-analytics-project', text: `项目：${data.groupName}` });

      const metrics = body.createDiv({ cls: 'rating-analytics-metrics' });
      [
        ['评分次数', String(data.count)],
        ['平均分', data.count ? this.plugin.formatAverage(data.avg) : '暂无数据'],
        ['中位数', data.count ? data.median.toFixed(2) : '暂无数据'],
        ['标准差（越低越稳定）', data.count ? data.standardDeviation.toFixed(2) : '暂无数据'],
        ['分数范围', data.count ? `${data.min} – ${data.max} 分` : '暂无数据'],
      ].forEach(([label, value]) => {
        const card = metrics.createDiv({ cls: 'rating-analytics-metric' });
        card.createDiv({ cls: 'rating-analytics-metric-label', text: label });
        card.createDiv({ cls: 'rating-analytics-metric-value', text: value });
      });

      const distSec = body.createDiv({ cls: 'rating-analytics-section' });
      distSec.createEl('h3', { text: '评分分布' });
      const maxCount = Math.max(...data.distribution.map((x) => x.count), 0);
      for (const item of data.distribution.slice().reverse()) {
        const row = distSec.createDiv({ cls: 'rating-analytics-distribution-row' });
        row.createDiv({ cls: 'rating-analytics-distribution-label', text: `${item.score} 分` });
        const bar = row.createDiv({ cls: 'rating-analytics-bar-track' }).createDiv({ cls: `rating-analytics-bar rating-option-${item.score}` });
        bar.style.width = maxCount ? `${(item.count / maxCount) * 100}%` : '0%';
        row.createDiv({ cls: 'rating-analytics-distribution-value', text: `${item.count} 次 · ${item.percent.toFixed(1)}%` });
      }

      const compSec = body.createDiv({ cls: 'rating-analytics-section' });
      compSec.createEl('h3', { text: '轮次对比' });
      if (!data.rounds.length) return compSec.createDiv({ text: '暂无轮次记录。' });

      const table = compSec.createDiv({ cls: 'rating-analytics-table-wrap' }).createEl('table', { cls: 'rating-analytics-table' });
      const head = table.createEl('thead').createEl('tr');
      ['轮次', '评分次数', '平均分', '分数范围'].forEach((t) => head.createEl('th', { text: t }));
      const tbody = table.createEl('tbody');
      data.rounds.slice().reverse().forEach((r) => {
        const tr = tbody.createEl('tr');
        tr.createEl('td', { text: `第 ${r.number} 轮` });
        tr.createEl('td', { text: String(r.count) });
        tr.createEl('td', { text: r.count ? this.plugin.formatAverage(r.avg) : '暂无数据' });
        tr.createEl('td', { text: r.count ? `${r.min} – ${r.max}` : '—' });
      });
    } catch (e) {
      console.error('[RatingPlugin] 加载数据看板失败', e);
      body.createDiv({ cls: 'rating-analytics-error', text: `加载数据看板失败：${e.message}` });
      new Notice('加载数据看板失败：' + e.message);
    }
  }

  renderSessionState() {
    const session = this.plugin.settings.ratingSession;
    this.setupEl.classList.toggle('is-hidden', Boolean(session));
    this.progressEl.classList.toggle('is-hidden', !session);
    if (!session) return;

    const completed = session.total !== null && session.count >= session.total;
    const prefix = session.groupName ? `${session.groupName} · ` : '';
    this.progressTextEl.setText(
      session.total === null
        ? `${prefix}第 ${session.waveNumber} 轮 · 已评分 ${session.count} 次（不限）`
        : `${prefix}第 ${session.waveNumber} 轮 · ${completed ? '完成' : '进度'} ${session.count} / ${session.total}`
    );

    const track = this.progressBarEl.parentElement;
    if (session.total === null) {
      this.progressBarEl.style.width = '100%';
      this.progressBarEl.classList.add('is-unlimited');
      track.removeAttribute('aria-valuenow');
      track.removeAttribute('aria-valuemax');
      track.setAttribute('aria-valuetext', `${session.count} 次，不限总数`);
    } else {
      this.progressBarEl.style.width = `${Math.min(100, (session.count / session.total) * 100)}%`;
      this.progressBarEl.classList.remove('is-unlimited');
      track.setAttribute('aria-valuenow', String(session.count));
      track.setAttribute('aria-valuemax', String(session.total));
      track.removeAttribute('aria-valuetext');
    }

    this.contentEl.querySelectorAll('.rating-option').forEach((opt) => {
      opt.classList.toggle('is-disabled', completed);
      opt.setAttribute('aria-disabled', String(completed));
    });
  }

  async refreshRoundAverage() {
    const session = this.plugin.settings.ratingSession;
    if (!session) return;
    const { scores } = await this.plugin.readWaveScores(session.filePath);
    if (this.plugin.settings.ratingSession !== session) return;
    if (session.count !== scores.length) {
      session.count = scores.length;
      this.renderSessionState();
      await this.plugin.saveSettings();
    }
    const avg = this.plugin.calcAverage(scores);
    this.roundAverageEl.setText(scores.length ? `本轮平均分：${this.plugin.formatAverage(avg)}` : '本轮平均分：尚无评分');
  }

  async startSession() {
    const groupName = this.plugin.settings.roundGroupName.trim();
    if (!groupName) return this.setupErrorEl.setText('请先在插件设置中选择或创建项目。');

    const raw = this.totalInputEl.value.trim();
    const total = raw === '' ? null : Number(raw);
    if (total !== null && (!Number.isInteger(total) || total < 1)) {
      return this.setupErrorEl.setText('请输入大于 0 的整数，或留空表示不限。');
    }

    this.setupErrorEl.setText('');
    const prev = this.plugin.settings.ratingSession;
    try {
      this.plugin.settings.ratingSession = await this.plugin.createWave(total, groupName);
      await this.plugin.saveSettings();
      await this.refreshCurrentDisplay();
      this.renderSessionState();
      this.roundAverageEl.setText('本轮平均分：尚无评分');
    } catch (e) {
      this.plugin.settings.ratingSession = prev;
      new Notice('开始本轮失败：' + e.message);
    }
  }

  async endSession() {
    const session = this.plugin.settings.ratingSession;
    if (!session) return;
    try {
      await this.plugin.finishWave(session);
      this.plugin.settings.ratingSession = null;
      await this.plugin.saveSettings();
      await this.refreshCurrentDisplay();
      this.renderSessionState();
    } catch (e) {
      new Notice('结束本轮失败：' + e.message);
    }
  }

  async refreshCurrentDisplay() {
    const s = this.plugin.settings.ratingSession;
    const groupName = s ? s.groupName : this.plugin.settings.roundGroupName;
    const stats = s
      ? await this.plugin.getStats(s.groupName, { overviewPath: s.overviewPath, collectionDirectory: s.collectionDirectory })
      : await this.plugin.getStats();
    if (!this.currentAvgTextEl) return;
    this.currentAvgTextEl.setText(
      stats.count === 0
        ? (groupName ? `${groupName} · 尚无评分记录` : '尚无评分记录')
        : `${groupName ? `${groupName} · ` : ''}累计平均分：${this.plugin.formatAverage(stats.avg)} · 共 ${stats.count} 次`
    );
  }

  async handleScore(score) {
    const s = this.plugin.settings.ratingSession;
    if (!s || this.scorePending || (s.total !== null && s.count >= s.total)) return;
    this.scorePending = true;
    try {
      const res = await this.plugin.writeRecord(score);
      if (!res) return;
      s.count = res.roundCount;
      await this.plugin.saveSettings();
      this.currentAvgTextEl?.setText(`${s.groupName ? `${s.groupName} · ` : ''}累计平均分：${this.plugin.formatAverage(res.avg)} · 共 ${s.count} 次`);
      this.roundAverageEl?.setText(`本轮平均分：${this.plugin.formatAverage(res.roundAvg)}`);
    } catch (e) {
      new Notice('保存本轮进度失败：' + e.message);
    } finally {
      this.scorePending = false;
      this.renderSessionState();
    }
  }
}

class RatingPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    try {
      await this.migrateLegacyStorage();
    } catch (e) {
      new Notice('Scorebook 数据迁移失败，插件未启动：' + e.message);
      throw e;
    }

    this.registerView(VIEW_TYPE, (leaf) => new RatingView(leaf, this));
    this.addRibbonIcon('star', '打开评分面板', () => this.activateView());
    this.addCommand({ id: 'open-rating-view', name: '打开评分面板', callback: () => this.activateView() });
    this.addSettingTab(new RatingSettingTab(this.app, this));
  }

  async activateView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      const rightLeaf = workspace.getRightLeaf(false);
      if (!rightLeaf) return new Notice('无法打开评分面板：没有可用的侧边栏'), null;
      leaf = rightLeaf;
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    workspace.revealLeaf(leaf);
    return leaf;
  }

  getFilePath() { return (this.settings.outputFile || '评分记录.md').replace(/^\/+/, ''); }
  getWaveDirectoryPath() {
    const dir = this.getFilePath().split('/').slice(0, -1).join('/');
    return [dir, 'Scorebook'].filter(Boolean).join('/');
  }
  getLegacyWaveDirectoryPath() {
    const parts = this.getFilePath().split('/');
    const name = parts.pop().replace(/\.md$/i, '');
    return [parts.join('/'), `${name}-波次`].filter(Boolean).join('/');
  }

  async migrateLegacyStorage() {
    const legacyRootPath = this.getLegacyWaveDirectoryPath();
    const currentRootPath = this.getWaveDirectoryPath();
    const legacyRoot = this.app.vault.getAbstractFileByPath(legacyRootPath);
    const currentRoot = this.app.vault.getAbstractFileByPath(currentRootPath);
    if (legacyRoot && currentRoot) throw new Error(`旧目录和新目录同时存在：${legacyRootPath}、${currentRootPath}`);
    if (currentRoot && !(currentRoot instanceof TFolder)) throw new Error(`Scorebook 路径已被非文件夹占用：${currentRootPath}`);

    let migrated = false;
    if (legacyRoot) {
      if (!(legacyRoot instanceof TFolder)) throw new Error(`旧评分目录不是文件夹：${legacyRootPath}`);
      const legacyOverviewName = this.getFilePath().split('/').pop();
      const prefix = `${legacyRootPath}/`;
      const folders = this.app.vault.getAllLoadedFiles().filter(
        (e) => e instanceof TFolder && e.path.startsWith(prefix) && !e.path.slice(prefix.length).includes('/')
      );
      const conflicts = folders.filter((f) =>
        `${f.path}/${legacyOverviewName}` !== `${f.path}/Overview.md` &&
        this.app.vault.getAbstractFileByPath(`${f.path}/${legacyOverviewName}`) &&
        this.app.vault.getAbstractFileByPath(`${f.path}/Overview.md`)
      );
      if (conflicts.length) throw new Error(`存在冲突总览文件：${conflicts.map((f) => f.name).join('、')}`);

      for (const f of folders) {
        const oldPath = `${f.path}/${legacyOverviewName}`;
        const newPath = `${f.path}/Overview.md`;
        const file = this.app.vault.getAbstractFileByPath(oldPath);
        if (oldPath !== newPath && file instanceof TFile) {
          await this.app.vault.rename(file, newPath);
          migrated = true;
        }
      }
      await this.app.vault.rename(legacyRoot, currentRootPath);
      migrated = true;
    }

    const session = this.settings.ratingSession;
    if (session && this.app.vault.getAbstractFileByPath(currentRootPath) instanceof TFolder) {
      let changed = false;
      const remap = (p) => typeof p === 'string' && (p === legacyRootPath || p.startsWith(`${legacyRootPath}/`))
        ? `${currentRootPath}${p.slice(legacyRootPath.length)}` : p;
      for (const k of ['filePath', 'collectionDirectory', 'overviewPath']) {
        const next = remap(session[k]);
        if (next !== session[k]) { session[k] = next; changed = true; }
      }
      const suffix = `/${this.getFilePath().split('/').pop()}`;
      if (typeof session.overviewPath === 'string' && session.overviewPath.startsWith(`${currentRootPath}/`) && session.overviewPath.endsWith(suffix)) {
        session.overviewPath = `${session.overviewPath.slice(0, session.overviewPath.lastIndexOf('/') + 1)}Overview.md`;
        changed = true;
      }
      if (changed) await this.saveSettings();
    }
    if (migrated) new Notice('评分数据已迁移到 Scorebook/项目/Overview.md。');
  }

  getCollectionDirectoryPath(groupName) {
    const safe = groupName.replace(/[\\/:*?"<>|#^[\]\r\n]/g, '-').replace(/^\.+|\.+$/g, '').trim();
    if (!safe) throw new Error('轮次文件夹名称无效');
    return `${this.getWaveDirectoryPath()}/${safe}`;
  }

  getProjectNames() {
    const prefix = `${this.getWaveDirectoryPath()}/`;
    const names = new Set();
    for (const e of this.app.vault.getAllLoadedFiles()) {
      if (!e.path.startsWith(prefix) || e.path.slice(prefix.length).includes('/')) continue;
      if (e instanceof TFolder) names.add(e.name);
      else if (e instanceof TFile && !/^\d+-.*\.md$/i.test(e.name)) {
        const n = e.name.replace(/\.[^.]+$/, '').trim();
        if (n) names.add(n);
      }
    }
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }

  async selectProject(name) {
    const projectName = name.trim();
    if (!projectName) throw new Error('项目名称不能为空');
    await this.ensureFolder(this.getCollectionDirectoryPath(projectName));
    const prev = this.settings.roundGroupName;
    this.settings.roundGroupName = projectName;
    try { await this.saveSettings(); } catch (e) { this.settings.roundGroupName = prev; throw e; }
  }

  getOverviewFilePath(groupName) { return `${this.getCollectionDirectoryPath(groupName)}/Overview.md`; }
  getWaveFilePath(number, groupName) { return `${this.getCollectionDirectoryPath(groupName)}/${String(number).padStart(3, '0')}-${number}.md`; }

  getWaveFiles(dir) {
    const prefix = `${dir}/`;
    return this.app.vault.getFiles().filter(
      (f) => f.path.startsWith(prefix) && !f.path.slice(prefix.length).includes('/') && /^\d+-.*\.md$/i.test(f.name)
    );
  }

  getNextWaveNumber(groupName) {
    const existing = this.getWaveFiles(this.getCollectionDirectoryPath(groupName))
      .map((f) => Number(f.name.match(/^(\d+)-/)?.[1]))
      .filter(Number.isSafeInteger);
    const highest = existing.length ? Math.max(...existing) : 0;
    let next = this.settings.currentWaveNumber ?? Math.max(this.settings.waveStartNumber, highest + 1);
    while (existing.includes(next)) next += 1;
    if (!Number.isSafeInteger(next) || next < 1) throw new Error('当前轮次编号超出有效范围');
    return next;
  }

  async ensureFolder(folderPath) {
    if (!folderPath || folderPath === '/' || this.app.vault.getAbstractFileByPath(folderPath)) return;
    const parent = folderPath.split('/').slice(0, -1).join('/');
    if (parent) await this.ensureFolder(parent);
    try { await this.app.vault.createFolder(folderPath); } catch (_) {}
  }

  parseScores(content) {
    if (!content) return [];
    return [...content.matchAll(/评分[：:]\s*(\d+)/g)]
      .map((m) => parseInt(m[1], 10))
      .filter((v) => v >= 1 && v <= 5);
  }

  calcAverage(scores) { return scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 0; }
  formatAverage(avg) { return `${avg.toFixed(2)} / 5（${(avg * 20).toFixed(2)} / 100）`; }
  formatDistribution(scores) {
    return [1, 2, 3, 4, 5].map((i) => `${i}分 × ${scores.filter((s) => s === i).length}`).join(' · ');
  }
  formatTimestamp(d = new Date()) {
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  async getStats(groupName = this.settings.roundGroupName, paths = {}) {
    const isLegacy = !groupName && !paths.collectionDirectory;
    const overview = this.app.vault.getAbstractFileByPath(paths.overviewPath || (isLegacy ? this.getFilePath() : this.getOverviewFilePath(groupName)));
    const scores = this.parseScores(overview instanceof TFile ? await this.app.vault.read(overview) : '');
    const waveDir = paths.collectionDirectory || (isLegacy ? this.getWaveDirectoryPath() : this.getCollectionDirectoryPath(groupName));
    for (const f of this.getWaveFiles(waveDir)) scores.push(...this.parseScores(await this.app.vault.read(f)));
    return { count: scores.length, avg: this.calcAverage(scores), scores };
  }

  async getAnalytics(groupName) {
    if (!groupName) throw new Error('请先选择项目');
    const stats = await this.getStats(groupName);
    const sorted = stats.scores.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = !sorted.length ? 0 : sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    const variance = sorted.length ? sorted.reduce((sum, s) => sum + (s - stats.avg) ** 2, 0) / sorted.length : 0;

    const rounds = [];
    for (const f of this.getWaveFiles(this.getCollectionDirectoryPath(groupName))) {
      const scores = this.parseScores(await this.app.vault.read(f));
      rounds.push({
        number: Number(f.name.match(/^(\d+)-/)?.[1]),
        count: scores.length,
        avg: this.calcAverage(scores),
        min: scores.length ? Math.min(...scores) : 0,
        max: scores.length ? Math.max(...scores) : 0,
      });
    }

    return {
      groupName,
      ...stats,
      median,
      standardDeviation: Math.sqrt(variance),
      min: sorted[0] ?? 0,
      max: sorted.at(-1) ?? 0,
      distribution: [1, 2, 3, 4, 5].map((score) => {
        const count = stats.scores.filter((v) => v === score).length;
        return { score, count, percent: stats.count ? (count / stats.count) * 100 : 0 };
      }),
      rounds: rounds.sort((a, b) => a.number - b.number),
    };
  }

  updateSummary(content, scores, avg) {
    const summary = [
      '<!-- rating-summary:start -->',
      '> [!summary] 评分概览',
      `> **平均分：${this.formatAverage(avg)}** · 共 ${scores.length} 次`,
      `> 分布：${this.formatDistribution(scores)}`,
      '<!-- rating-summary:end -->',
    ].join('\n');
    if (MARKERS.summary[1].test(content)) return content.replace(MARKERS.summary[1], summary);
    return `# 评分记录\n\n${summary}\n\n${content.replace(/^# 评分记录\s*/m, '')}`;
  }

  appendFormattedRecord(content, row) {
    const [start, end] = MARKERS.entries;
    const hasStart = content.includes(start);
    const hasEnd = content.includes(end);
    if (hasStart !== hasEnd) throw new Error('评分明细标记不完整');
    if (hasStart) {
      const endIdx = content.indexOf(end);
      return `${content.slice(0, endIdx).replace(/\n*$/, '\n')}${row}\n${content.slice(endIdx)}`;
    }
    return `${content.replace(/\s*$/, '')}\n\n${start}\n## 评分明细\n\n| 编号 | 时间 | 评分 | 累计平均 | 累计次数 |\n| ---: | --- | --- | ---: | ---: |\n${row}\n${end}\n`;
  }

  createWaveContent(wave) {
    return [
      `# ${wave.groupName} · 第 ${wave.waveNumber} 轮`,
      '',
      `> 轮次文件夹：${wave.groupName}`,
      `> 轮次序号：${wave.waveNumber}`,
      `> 开始时间：${wave.startedAt}`,
      '> 结束时间：进行中',
      '',
      '<!-- rating-summary:start -->',
      `> [!summary] ${wave.groupName} · 本轮概览`,
      '> 尚无评分记录',
      '<!-- rating-summary:end -->',
      '',
      '<!-- rating-entries:start -->',
      '## 评分明细',
      '',
      '| 编号 | 时间 | 评分 | 本轮平均 | 本轮次数 |',
      '| --- | --- | --- | ---: | ---: |',
      '<!-- rating-entries:end -->',
      '',
    ].join('\n');
  }

  updateWaveSummary(content, wave, scores, endedAt = null) {
    const summary = [
      '<!-- rating-summary:start -->',
      `> [!summary] ${wave.groupName ? `${wave.groupName} · ` : ''}本轮概览`,
      ...(wave.groupName ? [`> **轮次文件夹：${wave.groupName}**`] : []),
      `> **轮次序号：${wave.waveNumber}**`,
      `> **平均分：${scores.length ? this.formatAverage(this.calcAverage(scores)) : '尚无评分'}** · 共 ${scores.length} 次`,
      `> 分布：${this.formatDistribution(scores)}`,
      `> 开始时间：${wave.startedAt}`,
      `> 结束时间：${endedAt || '进行中'}`,
      '<!-- rating-summary:end -->',
    ].join('\n');
    return content.replace(MARKERS.summary[1], summary);
  }

  updateWaveIndex(content, wave, status, scores) {
    const [start, end] = MARKERS.waves;
    if (content.includes(start) !== content.includes(end)) throw new Error('轮次索引标记不完整');
    if (!content.includes(start)) {
      content = `${content.replace(/\s*$/, '')}\n\n## 轮次索引\n\n| 轮次序号 | 状态 | 评分次数 | 平均分 |\n| --- | --- | ---: | ---: |\n${start}\n${end}\n`;
    }
    const i = content.indexOf(start) + start.length;
    const j = content.indexOf(end, i);
    const link = wave.filePath.replace(/\.md$/i, '');
    const avg = scores.length ? this.formatAverage(this.calcAverage(scores)) : '尚无评分';
    const entry = `\n| [[${link}|第 ${wave.waveNumber} 轮]] | ${status} | ${scores.length} | ${avg} | <!-- rating-wave:${wave.waveNumber} -->`;
    const section = content.slice(i, j);
    const re = new RegExp(`\\n\\|[^\\n]*<!-- rating-wave:${wave.waveNumber} -->`);
    return `${content.slice(0, i)}${re.test(section) ? section.replace(re, entry) : `${section.replace(/\s*$/, '')}${entry}\n`}${content.slice(j)}`;
  }

  async readWaveScores(filePath) {
    const file = this.app.vault.getAbstractFileByPath(filePath);
    if (!(file instanceof TFile)) throw new Error(`找不到轮次记录文件：${filePath}`);
    const content = await this.app.vault.read(file);
    return { file, content, scores: this.parseScores(content) };
  }

  async createWave(total, groupName) {
    const waveNumber = this.getNextWaveNumber(groupName);
    const filePath = this.getWaveFilePath(waveNumber, groupName);
    if (this.app.vault.getAbstractFileByPath(filePath)) throw new Error(`轮次文件已存在：${filePath}`);
    const collectionDirectory = this.getCollectionDirectoryPath(groupName);
    await this.ensureFolder(collectionDirectory);
    const overviewPath = this.getOverviewFilePath(groupName);
    const wave = { waveNumber, groupName, collectionDirectory, overviewPath, total, count: 0, filePath, startedAt: this.formatTimestamp() };

    await this.app.vault.create(filePath, this.createWaveContent(wave));
    const overviewFile = this.app.vault.getAbstractFileByPath(overviewPath);
    const base = overviewFile instanceof TFile ? await this.app.vault.read(overviewFile) : `# ${groupName} · 评分总览\n\n`;
    const indexed = this.updateWaveIndex(base, wave, '进行中', []);
    overviewFile instanceof TFile
      ? await this.app.vault.modify(overviewFile, indexed)
      : await this.app.vault.create(overviewPath, indexed);
    return wave;
  }

  async finishWave(wave) {
    const { file, content, scores } = await this.readWaveScores(wave.filePath);
    const endedAt = this.formatTimestamp();
    await this.app.vault.modify(
      file,
      this.updateWaveSummary(content, wave, scores, endedAt).replace('> 结束时间：进行中', `> 结束时间：${endedAt}`)
    );

    const overviewPath = wave.overviewPath || this.getFilePath();
    const overviewFile = this.app.vault.getAbstractFileByPath(overviewPath);
    if (!(overviewFile instanceof TFile)) throw new Error(`找不到评分总览文件：${overviewPath}`);
    const stats = await this.getStats(wave.groupName, { overviewPath, collectionDirectory: wave.collectionDirectory || this.getWaveDirectoryPath() });
    let text = await this.app.vault.read(overviewFile);
    text = this.updateWaveIndex(this.updateSummary(text, stats.scores, stats.avg), wave, '已结束', scores);
    await this.app.vault.modify(overviewFile, text);
  }

  async writeRecord(score) {
    try {
      const wave = this.settings.ratingSession;
      if (!wave) throw new Error('当前没有进行中的轮次');
      const { file, content, scores } = await this.readWaveScores(wave.filePath);
      if (wave.total !== null && scores.length >= wave.total) throw new Error('本轮评分总数已达上限');

      scores.push(score);
      const roundAvg = this.calcAverage(scores);
      const globalStats = await this.getStats(wave.groupName, { overviewPath: wave.overviewPath, collectionDirectory: wave.collectionDirectory });
      globalStats.scores.push(score);
      globalStats.count += 1;
      globalStats.avg = this.calcAverage(globalStats.scores);

      const stars = `${'★'.repeat(score)}${'☆'.repeat(5 - score)}`;
      const rowId = `${String(wave.waveNumber).padStart(3, '0')}-${String(scores.length).padStart(3, '0')}`;
      const row = `| ${rowId} | ${this.formatTimestamp()} | ${stars}（评分：${score}） | ${this.formatAverage(roundAvg)} | ${scores.length} |`;
      await this.app.vault.modify(file, this.appendFormattedRecord(this.updateWaveSummary(content, wave, scores), row));
      return { ...globalStats, roundAvg, roundCount: scores.length };
    } catch (e) {
      console.error('[RatingPlugin] 写入失败', e);
      new Notice('写入评分记录失败：' + e.message);
      return null;
    }
  }

  async loadSettings() {
    const defaults = {
      outputFile: '评分记录.md',
      ratingSession: null,
      roundGroupName: '',
      currentWaveNumber: null,
      waveStartNumber: 1,
      descriptions: {
        1: '完全不能理解',
        2: '只能听懂少量词语或个别信息，整体理解困难',
        3: '能听懂一半内容，部分意思明白，但仍有较多不理解',
        4: '能理解主要内容，只有少量地方听不懂',
        5: '全部内容都能理解，没有明显困难',
      },
    };
    const data = await this.loadData();
    this.settings = { ...defaults, ...data };
    this.settings.roundGroupName = typeof this.settings.roundGroupName === 'string' ? this.settings.roundGroupName.trim() : '';
    if (!Number.isSafeInteger(this.settings.currentWaveNumber) || this.settings.currentWaveNumber < 1) this.settings.currentWaveNumber = null;
    if (!Number.isSafeInteger(this.settings.waveStartNumber) || this.settings.waveStartNumber < 1) this.settings.waveStartNumber = 1;
    this.settings.descriptions = { ...defaults.descriptions, ...(data?.descriptions || {}) };

    const s = this.settings.ratingSession;
    const valid = s && Number.isSafeInteger(s.waveNumber) && s.waveNumber >= 1 && typeof s.filePath === 'string' && s.filePath &&
      typeof s.startedAt === 'string' && Number.isInteger(s.count) && s.count >= 0 &&
      (s.total === null || (Number.isInteger(s.total) && s.total >= 1));
    if (!valid) this.settings.ratingSession = null;
  }

  async saveSettings() { await this.saveData(this.settings); }
}

class RatingSettingTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    new Setting(containerEl).setName('项目与轮次设置').setHeading();

    const projects = new Set([...this.plugin.getProjectNames(), ...(this.plugin.settings.roundGroupName ? [this.plugin.settings.roundGroupName] : [])]);
    let nameInput, dropdown;

    new Setting(containerEl)
      .setName('项目名称')
      .setDesc('输入新项目名称并确认，或从已有项目下拉框切换。')
      .addText((t) => { nameInput = t.inputEl; t.setPlaceholder('请输入名称').setValue(this.plugin.settings.roundGroupName); })
      .addButton((b) => b.setButtonText('清除').onClick(async () => {
        const prev = this.plugin.settings.roundGroupName;
        this.plugin.settings.roundGroupName = '';
        try { await this.plugin.saveSettings(); nameInput.value = ''; dropdown.setValue(''); }
        catch (e) { this.plugin.settings.roundGroupName = prev; new Notice('清除项目选择失败：' + e.message); }
      }))
      .addButton((b) => b.setButtonText('确定').setCta().onClick(async () => {
        const name = nameInput.value.trim();
        if (!name) return new Notice('请输入轮次文件夹名称。');
        try {
          await this.plugin.selectProject(name);
          nameInput.value = name;
          if (!projects.has(name)) { dropdown.addOption(name, name); projects.add(name); }
          dropdown.setValue(name);
          new Notice('已选择项目：' + name);
        } catch (e) { new Notice('创建或选择项目失败：' + e.message); }
      }));

    new Setting(containerEl).setName('选择已有项目').addDropdown((d) => {
      dropdown = d;
      d.addOption('', '选择项目');
      projects.forEach((n) => d.addOption(n, n));
      d.setValue(this.plugin.settings.roundGroupName || '').onChange(async (name) => {
        if (!name) return;
        try { await this.plugin.selectProject(name); nameInput.value = name; }
        catch (e) { new Notice('切换项目失败：' + e.message); }
      });
    });

    const addNumSetting = (name, desc, placeholder, key, allowEmpty) => {
      new Setting(containerEl).setName(name).setDesc(desc).addText((t) => {
        Object.assign(t.inputEl, { type: 'number', min: '1', step: '1' });
        const cur = this.plugin.settings[key];
        t.setPlaceholder(placeholder).setValue(cur === null ? '' : String(cur)).onChange(async (v) => {
          const trim = v.trim();
          if (allowEmpty && trim === '') { this.plugin.settings[key] = null; return this.plugin.saveSettings(); }
          const n = Number(trim);
          if (Number.isSafeInteger(n) && n >= 1) { this.plugin.settings[key] = n; await this.plugin.saveSettings(); }
        });
      });
    };

    addNumSetting('轮次起始编号', '当前轮次编号留空时，在轮次文件夹内从此编号开始自动递增。', '1', 'waveStartNumber', false);
    addNumSetting('当前轮次编号', '留空时按起始编号和已有记录自动编号；填写数字时优先使用该编号，若已占用则顺延。', '空值时自动编号', 'currentWaveNumber', true);

    const details = containerEl.createEl('details', { cls: 'score-tapper-description-settings' });
    details.createEl('summary', { text: '各分值说明' });
    for (let i = 1; i <= 5; i++) {
      new Setting(details).setName(`${i} 分`).addText((t) =>
        t.setPlaceholder('补充说明').setValue(this.plugin.settings.descriptions[i] || '').onChange(async (v) => {
          this.plugin.settings.descriptions[i] = v;
          await this.plugin.saveSettings();
        })
      );
    }
  }

  hide() {
    this.plugin.app.workspace.getLeavesOfType(VIEW_TYPE).forEach((leaf) => {
      if (leaf.view instanceof RatingView) leaf.view.refreshAll(true);
    });
  }
}

module.exports = RatingPlugin;