export type BrowserTabStub = {
  id: number;
  url: string;
  title: string;
  active: boolean;
  status: string;
};

export const browserInteractionStub = (browserTab: BrowserTabStub, listener: () => void) => ({
  runtime: { onMessage: { addListener: listener } },
  action: { onClicked: { addListener: listener }, setBadgeText: () => {}, setBadgeBackgroundColor: () => {} },
  tabs: {
    onRemoved: { addListener: listener },
    query: async () => [browserTab],
    get: async () => browserTab,
  },
});
