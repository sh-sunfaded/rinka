/* rinka: Firefox 140 optional data collection consent とC3/C4/C5 storage area consent の共通helper。
 * options.js と background.js が共有する。Firefoxのpermission状態を正本にし、storage areaごとの同意だけを
 * extension storageの rinkaStorageArea.local／session／cookie／indexeddb へ保存する。ページstorageの値は決して保存しない。
 * 読込失敗・未知値は空へ倒す（fail-closed）。
 */

(() => {
  const NAMES = ["personallyIdentifyingInfo", "authenticationInfo"];
  const GUIDES = {
    personallyIdentifyingInfo: "rinka: page_fillは既定OFFです。Firefoxのrinkaオプションで personallyIdentifyingInfo（フォーム入力）を許可してください",
    authenticationInfo: "rinka: 認証情報の利用は既定OFFです。Firefoxのrinkaオプションで authenticationInfo（Authorization header・password fill・fetch_page）を許可してください",
  };

  const isCapability = (value) => NAMES.includes(value);

  const normalize = (value) => {
    const raw = Array.isArray(value) ? value : value && typeof value === "object" && Array.isArray(value.data_collection) ? value.data_collection : [];
    const out = [];
    for (const name of raw) {
      if (isCapability(name) && !out.includes(name)) out.push(name);
    }
    return out;
  };

  const read = async (permissionsApi) => {
    try {
      return normalize(await permissionsApi.getAll());
    } catch {
      // Firefoxが状態を返せない間は、同意済みとみなさない
      return [];
    }
  };

  const require = (granted, capability) => {
    if (!isCapability(capability)) throw new Error(`rinka: 未知のdata collection capabilityです: ${String(capability)}`);
    if (!normalize(granted).includes(capability)) throw new Error(GUIDES[capability]);
  };

  /** click/change handlerから直接呼ぶ。request/removeより前へawaitを挟まずuser activationを保つ。 */
  const set = async (permissionsApi, capability, enabled) => {
    if (!isCapability(capability)) throw new Error(`rinka: 未知のdata collection capabilityです: ${String(capability)}`);
    const permission = { data_collection: [capability] };
    const changed = enabled ? await permissionsApi.request(permission) : await permissionsApi.remove(permission);
    const granted = await read(permissionsApi);
    return { changed, granted };
  };

  const STORAGE_AREAS = ["local", "session", "cookie", "indexeddb"];
  const STORAGE_KEYS = {
    local: "rinkaStorageArea.local",
    session: "rinkaStorageArea.session",
    cookie: "rinkaStorageArea.cookie",
    indexeddb: "rinkaStorageArea.indexeddb",
  };
  const STORAGE_GUIDES = {
    local: "rinka: localStorageの読み取りは既定OFFです。rinkaオプションで localStorage を許可してください",
    session: "rinka: sessionStorageの読み取りは既定OFFです。rinkaオプションで sessionStorage を許可してください",
    cookie: "rinka: document.cookieの読み取りは既定OFFです。rinkaオプションで cookie を許可してください",
    indexeddb: "rinka: IndexedDBの読み取りは既定OFFです。rinkaオプションで IndexedDB を許可してください",
  };

  const isStorageArea = (value) => STORAGE_AREAS.includes(value);

  const normalizeStorageAreas = (value) => {
    if (!Array.isArray(value)) return [];
    const out = [];
    for (const area of value) {
      if (isStorageArea(area) && !out.includes(area)) out.push(area);
    }
    return out;
  };

  const readStorageAreas = async (storageApi) => {
    try {
      const stored = await storageApi.local.get(Object.values(STORAGE_KEYS));
      if (!stored || typeof stored !== "object") return [];
      return STORAGE_AREAS.filter((area) => stored[STORAGE_KEYS[area]] === true);
    } catch {
      return [];
    }
  };

  const requireStorageArea = (granted, area) => {
    if (!isStorageArea(area)) throw new Error(`rinka: 未知のstorage areaです: ${String(area)}`);
    if (!normalizeStorageAreas(granted).includes(area)) throw new Error(STORAGE_GUIDES[area]);
  };

  /** area別のkeyへbooleanだけを保存し、他areaの同時更新を上書きしない。ページstorageの値は保存しない。 */
  const setStorageArea = async (storageApi, area, enabled) => {
    if (!isStorageArea(area)) throw new Error(`rinka: 未知のstorage areaです: ${String(area)}`);
    await storageApi.local.set({ [STORAGE_KEYS[area]]: enabled === true });
    return readStorageAreas(storageApi);
  };

  globalThis.rinkaCapabilities = {
    NAMES, GUIDES, isCapability, normalize, read, require, set,
    STORAGE_AREAS, STORAGE_KEYS, STORAGE_GUIDES, isStorageArea,
    normalizeStorageAreas, readStorageAreas, requireStorageArea, setStorageArea,
  };
})();
