// node e2e/image-mention.mjs (uses the workspace esbuild, no Next server)
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const shell = await readFile(root + 'components/AppShell.tsx', 'utf8');
const callback = shell.slice(shell.indexOf('  const handleAtMention ='), shell.indexOf('  const handleAtMentions ='));
assert.match(shell, /<ImageMentionContext.Provider value=\{handleAtMention\}>\s*<ChatWindow/);
assert.match(shell, /<FileViewer\s[^]*?onAtMention=\{showChat \? handleAtMention : undefined\}/);
const fixture = `
import { useCallback, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { FileViewer } from './components/FileViewer';
import { MarkdownBody } from './components/MarkdownBody';
import { ImageMentionContext } from './components/ImagePreview';
import { ChatInput } from './components/ChatInput';
import { I18nProvider } from './hooks/useI18n';
import { buildAtMentionText } from './lib/file-fuzzy';
window.sends = 0;
window.closedPanels = [];
function Fixture() {
  const chatInputRef = useRef(null);
  const isMobile = innerWidth < 640;
  const setRightPanelOpen = open => window.closedPanels.push(['right',open]);
  const setSidebarOpen = open => window.closedPanels.push(['left',open]);
  ${callback}
  return <I18nProvider>
    <section>
      <ImageMentionContext.Provider value={handleAtMention}>
        <MarkdownBody cwd="/demo" sessionId="fixture">{'![Chart](assets/blue%20chart.png)'}</MarkdownBody>
      </ImageMentionContext.Provider>
      <ChatInput ref={chatInputRef} compact onSend={()=>window.sends++} modelList={[]} modelNames={{}}
        queuedMessages={{steering:[],followUp:[]}} slashCommands={[]} availableThinkingLevels={[]} />
    </section>
    <aside><FileViewer cwd="/demo" filePath={location.hash === '#md' ? '/demo/docs/view.md' : '/demo/assets/green chart.png'}
      initialDisplayMode="preview" watchEnabled={false} onAtMention={handleAtMention} /></aside>
  </I18nProvider>;
}
createRoot(document.querySelector('main')).render(<Fixture/>);`;
const js = await build({ absWorkingDir: root, stdin: { contents: fixture, loader: 'tsx', resolveDir: root },
  jsx: 'automatic', bundle: true, write: false, define: { 'process.env.NODE_ENV': '"production"' } });
const css = await readFile(root + 'app/globals.css', 'utf8');
const browser = await chromium.launch({ env: { ...process.env,
  LD_LIBRARY_PATH: [process.env.LD_LIBRARY_PATH, '/home/aoi/miniconda3/envs/agentSMark/lib'].filter(Boolean).join(':') } });
try {
  for (const width of [940, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 760 }, hasTouch: width === 320 });
    const errors = [];
    page.on('pageerror', e => { errors.push(e.message); console.error(e); });
    page.setDefaultTimeout(4000);
    await page.route('**/*', route => {
      const req = route.request();
      if (req.resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: '<main></main>' });
      if (req.resourceType() === 'image') {
        const color = req.url().includes('blue') ? '#427fca' : '#279579';
        return route.fulfill({ contentType: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="230"><rect width="400" height="230" fill="#edf2f6"/><path d="M36 24V200H376" stroke="#8296a4" fill="none"/><path d="M80 199V156 M145 199V90 M210 199V127 M275 199V62 M340 199V35" stroke="${color}" stroke-width="36"/></svg>` });
      }
      if (req.url().includes('view.md')) return route.fulfill({ json: { language:'markdown', content: '![green](../assets/green%20chart.png)', size: 40, mtimeMs: 1 } });
      return route.abort();
    });
    for (const mode of ['image','md']) {
      await page.goto(`https://fixture.invalid/${mode}#${mode}`);
      await page.addStyleTag({ content: css.replace(/^@import .*$/gm, '') + `
        main { display:grid; grid-template-columns: minmax(0,1fr) minmax(0,1fr); height:440px; }
        section { padding:16px; min-width:0 } aside { min-width:0; border-left:1px solid var(--border) }
        @media(max-width:640px){main {grid-template-columns:100%; height:740px;grid-template-rows:340px 400px}}` });
      await page.addScriptTag({ content: js.outputFiles[0].text });
      const input = page.locator('section textarea').first();
      const click = async (target) => width === 320 ? target.tap() : target.click();
      for (const area of mode === 'md' ? ['aside'] : ['aside','section']) {
        const panel = page.locator(area);
        const image = panel.locator('img').first();
        await image.waitFor();
        await image.evaluate(img => img.decode());
        if (area === 'section') assert.match(await image.getAttribute('src'), /type=thumb/);
        const name = area === 'aside' ? 'green' : 'blue';
        const text = `Check @"assets/${name} chart.png" `;
        for (const fullscreen of [false,true]) {
          await input.fill('Check');
          if (fullscreen) {
            await click(image);
            await page.locator('dialog[open]').waitFor();
            assert.match(await page.locator('dialog img').getAttribute('src'), /type=read/);
          }
          const action = fullscreen ? page.locator('dialog').getByText('@', {exact:true}) :
            mode === 'image' && area === 'aside' ? panel.locator('button.file-viewer-icon-button').first() : panel.getByText('@',{exact:true});
          await click(action);
          await page.waitForFunction(expected => document.activeElement?.value === expected, text);
          assert.equal(await page.locator('dialog[open]').count(), 0);
          assert.equal(await page.evaluate(() => window.sends), 0);
          assert.deepEqual(await page.evaluate(() => window.closedPanels.splice(0)), width === 320 ? [['right',false],['left',false]] : []);
          if (width === 940 && mode === 'image' && area === 'aside' && !fullscreen)
            await page.locator('main').screenshot({ path: root + '../media/pi-web-v31/mention.png' });
        }
      }
      console.log(width, mode, 'passed');
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally { await browser.close(); }
