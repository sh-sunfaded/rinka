/* rinka: Firefox 140 optional data collection consent の共通helper。
 * options.js と background.js が共有する。独自storageを持たず、Firefoxのpermission状態を正本にする。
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

  globalThis.rinkaCapabilities = { NAMES, GUIDES, isCapability, normalize, read, require, set };
})();
