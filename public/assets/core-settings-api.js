// ======================= 全局设置（密钥只保存在服务端） =======================
const settings = {
  get: () => S.settings,
  provider: (id) => S.settings.providers.find((p) => p.id === id),
  models: () => S.settings.models,
  model: (id) => S.settings?.models.find((m) => m.id === id),
  enabledModels: () => S.settings.models.filter((m) => m.enabled),
  /** 界面里会直接修改 S.settings 的对象再调用 patch，这里把可修改的部分整体提交 */
  patch(p = {}) {
    Object.assign(S.settings, p);
    const x = S.settings;
    return act("settings.patch", { defaultModel: x.defaultModel, defaultEffort: x.defaultEffort, models: x.models, runtimes: x.runtimes, budget: x.budget, guard: x.guard, notify: x.notify, qa: x.qa, concurrency: x.concurrency, fallback: x.fallback, escalation: x.escalation, smallTickets: x.smallTickets }).catch(fail);
  },
  verifyProvider: (id, f) => act("settings.verifyProvider", id ?? null, f),
  removeProvider: (id) => act("settings.removeProvider", id),
  listProviderModels: (id) => act("settings.listProviderModels", id),
  saveModel: (m) => act("settings.saveModel", m),
  removeModel: (id) => act("settings.removeModel", id),
  githubPAT: (token) => act("settings.connectGithub", token),
  disconnectGithub: () => act("settings.disconnectGithub"),
  connectLinear: (token) => act("settings.connectLinear", token),
  refreshLinearTeams: () => act("settings.refreshLinearTeams"),
  disconnectLinear: () => act("settings.disconnectLinear"),
};
const modelLabel = (id) => settings.model(id)?.label ?? MODELS.find((m) => m.id === id)?.name ?? id;
