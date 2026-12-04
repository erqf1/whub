'use strict';

// Bilder für die Website (mert.win/hub): echtes W Hub mit echten Releases von GitHub und den eingebauten
// Web-Programmen, unsichtbar. Liest nur - installiert wird nichts.
// Aufruf (echte Daten): npx electron . --siteshots <ordner>   -> <ordner>/shots/*.webp
// Hell und dunkel, Deutsch und Englisch: Startseite, Entdecken, Programm-Details, Updates, Web-Programme,
// Details eines Web-Programms, ein geöffnetes Web-Programm, Einstellungen.
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

module.exports = async function siteshots(win, dir, hub) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const js = (code) => win.webContents.executeJavaScript(code);
  const out = path.join(dir, 'shots');
  fs.mkdirSync(out, { recursive: true });
  const only = (process.env.WHUB_SHOTS || '').split(',').filter(Boolean);
  /** Bild eines Fensters als WebP (im Fenster von W Hub umgewandelt) */
  const snap = async (name, from = win) => {
    if (only.length && !only.some((o) => name.startsWith(o))) return;
    await sleep(800);
    // unter Xvfb klappt die erste Aufnahme manchmal nicht (UnknownVizError): neu versuchen, sonst auslassen
    let img = null;
    for (let i = 0; i < 4 && !img; i++) {
      try {
        img = await from.webContents.capturePage();
        if (img.isEmpty()) img = null;
      } catch (e) {
        console.log('Aufnahme', name, 'noch einmal:', e.message);
      }
      if (!img) await sleep(1000);
    }
    if (!img) {
      console.log('Bild', name, 'ausgelassen');
      return;
    }
    const b64 = img.toPNG().toString('base64');
    const webp = await js(`(async () => {
      const i = new Image(); i.src = 'data:image/png;base64,${b64}'; await i.decode();
      const c = document.createElement('canvas'); c.width = i.width; c.height = i.height;
      c.getContext('2d').drawImage(i, 0, 0);
      return c.toDataURL('image/webp', 0.88).split(',')[1];
    })()`);
    fs.writeFileSync(path.join(out, `${name}.webp`), Buffer.from(webp, 'base64'));
    console.log('Bild', name, img.getSize());
  };
  const until = async (code, ms = 15000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await js(code).catch(() => false)) return true;
      await sleep(100);
    }
    return false;
  };
  try {
    await until('window.__ready === true', 30000);
    // Fensterknöpfe einzeichnen (die echten zeichnet das System, ein Bildschirmfoto der Seite enthält sie nicht)
    const gnomeBtns = (fg, bg) => {
      const c = (x, d) => `<circle cx="${x}" cy="12" r="12" fill="${bg}"/><path d="${d}" stroke="${fg}" stroke-width="1.6" fill="none" stroke-linecap="round"/>`;
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="24">${c(12, 'M8 15.5h8')}${c(48, 'M44 8.5h8v7h-8z')}${c(84, 'M80.5 8.5l7 7M87.5 8.5l-7 7')}</svg>`;
      return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
    };
    const capCss = `
      :root[data-chrome="overlay"] .tb-caption { display: flex !important; align-items: center; justify-content: flex-end; overflow: hidden; }
      :root[data-look="fluent"] .tb-caption { min-width: 138px; }
      :root[data-look="fluent"] .tb-caption::before { content: "\\E921\\E922\\E8BB"; width: 138px; flex: none; text-indent: 18px; letter-spacing: 36px; white-space: nowrap; overflow: hidden; font: 10px/1 "Segoe Fluent Icons"; color: var(--text); }
      :root[data-look="adwaita"] .tb-caption { min-width: 108px; }
      :root[data-look="adwaita"] .tb-caption::before { content: ""; width: 96px; height: 24px; margin-right: 12px; flex: none; background: ${gnomeBtns('#ffffff', 'rgba(255,255,255,0.1)')}; }
      :root[data-look="adwaita"][data-mode="light"] .tb-caption::before, :root[data-look="adwaita"][data-theme="light"] .tb-caption::before { background: ${gnomeBtns('#2e3436', 'rgba(0,0,6,0.08)')}; }`;
    await win.webContents.insertCSS(capCss);
    win.setContentSize(1280, 800);
    await sleep(600);
    // Meine Programme mit einem Beispielordner (nur im Test-Benutzerordner gespeichert)
    const home = (lang) => js(`(() => { const s = window.__hub.settings(); s.folders = []; s.homeOrder = []; s.hidden = []; window.__hub.addFolder('${lang === 'de' ? 'Schule' : 'School'}', 'voca'); window.__hub.moveToFolder('pse', s.folders[0].id); window.__hub.go('home'); })()`);
    for (const mode of ['dark', 'light']) {
      await js(`window.__hub.setSetting('mode', '${mode}')`);
      for (const lang of ['de', 'en']) {
        const n = (x) => `${x}-${mode === 'light' ? 'light-' : ''}${lang}`;
        await js(`window.__hub.setSetting('language', '${lang}')`);
        await home(lang);
        await snap(n('home'));
        await js(`window.__hub.go('discover'); document.querySelector('#view').scrollTop = 0`);
        await snap(n('discover'));
        await js(`window.__hub.go('app', 'vid')`);
        await snap(n('app'));
        await js(`window.__hub.go('app', 'pic')`);
        await snap(n('app-pic'));
        await js(`window.__hub.go('updates')`);
        await snap(n('updates'));
        await js(`window.__hub.go('webapps')`);
        await snap(n('webapps'));
        await js(`window.__hub.go('app', 'skin')`);
        await snap(n('webapp-skin'));
        await js(`window.__hub.go('home'); document.querySelector('#settings-btn').click()`);
        await sleep(1200); // Dialog fertig eingeblendet
        await snap(n('settings'));
        await js(`document.querySelectorAll('.overlay').forEach((o) => o.remove())`);
      }
    }
    // Stil GNOME (libadwaita) zum Vergleich, dunkel und hell (nur sinnvoll unter Linux aufgenommen)
    const look0 = await js('window.__hub.settings().look');
    for (const mode of ['dark', 'light']) {
      await js(`window.__hub.setSetting('mode', '${mode}')`);
      for (const lang of ['de', 'en']) {
        await js(`window.__hub.setSetting('language', '${lang}'); window.__hub.setSetting('look', 'adwaita')`);
        await home(lang);
        await snap(`linux-${mode === 'light' ? 'light-' : ''}${lang}`);
      }
    }
    await js(`window.__hub.setSetting('look', ${JSON.stringify(look0)}); window.__hub.setSetting('mode', 'dark')`);
    // geöffnete Web-Programme (eigene Fenster, offline aus dem eingebauten Schnappschuss)
    for (const id of ['pse', 'qr', 'web', 'deal']) {
      if (only.length && !only.some((o) => `open-${id}`.startsWith(o))) continue;
      if (!(await hub.openWebApp(id))) continue;
      let w = null;
      for (let i = 0; i < 80 && !w; i++) {
        w = [...hub.webWins.entries()].find(([k]) => k.startsWith(`${id}|`))?.[1] || null;
        await sleep(100);
      }
      if (!w) continue;
      w.setContentSize(1280, 800);
      for (let i = 0; i < 80 && w.webContents.isLoading(); i++) await sleep(100);
      await sleep(1500);
      await snap(`open-${id}`, w);
      w.close();
    }
  } catch (e) {
    console.log('Fehler:', e && e.stack ? e.stack : e);
  }
  app.exit(0);
};
