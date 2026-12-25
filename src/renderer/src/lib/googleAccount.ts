import { useStore, wv } from '../store'

const HOME = 'https://www.google.com/'
const pending = new Set<string>()

/** Вход начинается на сайте, как при ручном входе: ссылку и контекст перехода создаёт сам Google. */
export function openGoogleAccount(): void {
  pending.add(useStore.getState().newTab(HOME))
}

export function cancelGoogleAccountEntry(id: string): void {
  pending.delete(id)
}

export function continueGoogleAccountEntry(id: string): void {
  if (!pending.has(id)) return
  const view = wv(id)
  if (!view) return
  let url: URL
  try {
    url = new URL(view.getURL())
  } catch {
    pending.delete(id)
    return
  }
  // Если сначала нужен выбор cookie Google, пользователь проходит его на самом сайте.
  if (url.origin === 'https://consent.google.com') return
  pending.delete(id)
  if (url.origin !== 'https://www.google.com' || url.pathname !== '/') return
  void view.executeJavaScript(String.raw`(() => {
    if (location.origin !== 'https://www.google.com' || location.pathname !== '/') return;
    const rankOf = (pathname) => {
      if (/^\/(?:AddSession|ServiceLogin|AccountChooser|v3\/signin)(?:\/|$)/.test(pathname)) return 2;
      if (/^\/SignOutOptions(?:\/|$)/.test(pathname)) return 1;
      return 0;
    };
    const find = () => {
      let best = null;
      let bestRank = 0;
      for (const a of document.querySelectorAll('a[href]')) {
        let u;
        try { u = new URL(a.href); } catch { continue; }
        if (u.origin !== 'https://accounts.google.com') continue;
        const rank = rankOf(u.pathname);
        if (rank <= bestRank) continue;
        if (!a.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })) continue;
        if (![...a.getClientRects()].some(r => r.width > 0 && r.height > 0)) continue;
        best = a;
        bestRank = rank;
        if (bestRank === 2) break;
      }
      return best;
    };
    const click = () => {
      if (location.origin !== 'https://www.google.com' || location.pathname !== '/') return false;
      const a = find();
      if (!a) return false;
      a.click();
      return true;
    };
    if (click()) return;
    // Шапка может появиться позже основного документа. При другой разметке остаётся обычный сайт Google.
    const observer = new MutationObserver(() => { if (click()) observer.disconnect(); });
    observer.observe(document.documentElement, {
      childList: true, subtree: true, attributes: true,
      attributeFilter: ['href', 'class', 'style', 'hidden', 'aria-hidden']
    });
    setTimeout(() => observer.disconnect(), 5000);
  })()`, true).catch(() => undefined)
}
