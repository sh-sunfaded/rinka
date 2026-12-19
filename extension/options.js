/* rinka options: user gestureからFirefoxのoptional data collection consentを変更する。 */

(() => {
  const statusText = (granted) => {
    const enabled = rinkaCapabilities.NAMES.filter((name) => granted.includes(name));
    return enabled.length === 0 ? "optional同意はありません。2機能ともOFFです。" : `許可中: ${enabled.join(", ")}`;
  };

  const init = () => {
    const boxes = rinkaCapabilities.NAMES.map((name) => document.getElementById(name));
    const status = document.getElementById("status");

    const render = (granted) => {
      for (const box of boxes) box.checked = granted.includes(box.id);
      status.textContent = statusText(granted);
    };

    const refresh = async () => {
      render(await rinkaCapabilities.read(browser.permissions));
    };

    const change = async (name, box) => {
      box.disabled = true;
      try {
        // click/changeのuser activationを保つため、他のawaitより先にrequest/removeを呼ぶ。
        const result = await rinkaCapabilities.set(browser.permissions, name, box.checked);
        render(result.granted);
        if (!result.changed) status.textContent = `Firefoxが変更を許可しませんでした。${statusText(result.granted)}`;
        await browser.runtime.sendMessage({ t: "capabilities/refresh" });
      } catch (e) {
        status.textContent = `設定を変更できませんでした: ${e instanceof Error ? e.message : String(e)}`;
        await refresh();
      } finally {
        box.disabled = false;
      }
    };

    for (const box of boxes) {
      box.addEventListener("change", () => { void change(box.id, box); });
    }
    void refresh();
  };

  document.addEventListener("DOMContentLoaded", init);
})();
