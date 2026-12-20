/* rinka options: user gestureからFirefoxのoptional consentとC3/C4/C5 storage area同意を変更する。 */

(() => {
  const areaBoxes = [
    { id: "storageLocal", area: "local" },
    { id: "storageSession", area: "session" },
    { id: "storageCookie", area: "cookie" },
    { id: "storageIndexedDb", area: "indexeddb" },
  ];

  const statusText = (granted, areas) => {
    const enabled = rinkaCapabilities.NAMES.filter((name) => granted.includes(name));
    const optional = enabled.length === 0 ? "optional同意はありません。" : `optional許可中: ${enabled.join(", ")}`;
    const storage = areas.length === 0 ? "storage areaはすべてOFFです。" : `storage許可中: ${areas.join(", ")}`;
    return `${optional}${storage}`;
  };

  const init = () => {
    const boxes = rinkaCapabilities.NAMES.map((name) => document.getElementById(name));
    const stocks = areaBoxes.map((item) => ({ ...item, box: document.getElementById(item.id) }));
    const status = document.getElementById("status");

    const render = (granted, areas) => {
      for (const box of boxes) box.checked = granted.includes(box.id);
      for (const item of stocks) item.box.checked = areas.includes(item.area);
      status.textContent = statusText(granted, areas);
    };

    const refresh = async () => {
      const granted = await rinkaCapabilities.read(browser.permissions);
      const areas = await rinkaCapabilities.readStorageAreas(browser.storage);
      render(granted, areas);
    };

    const notify = async () => {
      await browser.runtime.sendMessage({ t: "capabilities/refresh" });
    };

    const change = async (name, box) => {
      box.disabled = true;
      try {
        // click/changeのuser activationを保つため、他のawaitより先にrequest/removeを呼ぶ。
        const result = await rinkaCapabilities.set(browser.permissions, name, box.checked);
        const areas = await rinkaCapabilities.readStorageAreas(browser.storage);
        render(result.granted, areas);
        if (!result.changed) status.textContent = `Firefoxが変更を許可しませんでした。${statusText(result.granted, areas)}`;
        await notify();
      } catch (e) {
        status.textContent = `設定を変更できませんでした: ${e instanceof Error ? e.message : String(e)}`;
        await refresh();
      } finally {
        box.disabled = false;
      }
    };

    const changeArea = async (area, box) => {
      box.disabled = true;
      try {
        const areas = await rinkaCapabilities.setStorageArea(browser.storage, area, box.checked);
        const granted = await rinkaCapabilities.read(browser.permissions);
        render(granted, areas);
        await notify();
      } catch (e) {
        status.textContent = `storage同意を変更できませんでした: ${e instanceof Error ? e.message : String(e)}`;
        await refresh();
      } finally {
        box.disabled = false;
      }
    };

    for (const box of boxes) {
      box.addEventListener("change", () => { void change(box.id, box); });
    }
    for (const item of stocks) {
      item.box.addEventListener("change", () => { void changeArea(item.area, item.box); });
    }
    void refresh();
  };

  document.addEventListener("DOMContentLoaded", init);
})();
