// 화면(collector가 제공하는 빌드본)을 headless Chromium으로 열고, 소스 수정 없이
// EventSource를 감싸 `batch` 메시지 수신 시각과 상단 KPI 처리량 표시를 기록한다.
// 사용: node browser-probe.mjs <화면 URL> <결과 JSON 경로>
// 테스트 종료 표시(eventType:test, phase:ended)를 받은 뒤 3초 더 기록하고 끝낸다.
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const [url, out] = process.argv.slice(2);

const probe = () => {
  const records = []; const kpi = []; const batches = []; const state = { ended: false, endedAt: 0, opened: 0 };
  window.__probe = { records, kpi, batches, state };
  const Original = window.EventSource;
  window.EventSource = class extends Original {
    constructor(...args) {
      super(...args);
      this.addEventListener('open', () => { state.opened = Date.now(); });
      // 화면의 리스너보다 먼저 등록되므로 화면 처리 시간이 수신 시각에 섞이지 않는다.
      this.addEventListener('batch', message => {
        const receivedAt = Date.now(); const events = JSON.parse(message.data);
        batches.push([receivedAt, events.length]);
        for (const event of events) {
          if (event.eventType === 'test' && event.phase === 'ended') { state.ended = true; state.endedAt = receivedAt; }
          if (event.phase === 'completed' || event.phase === 'aborted') records.push([event.timestamp, receivedAt, event.startedAt]);
        }
      });
    }
  };
  setInterval(() => {
    const value = document.getElementById('jlt-kpi-throughput-value');
    const status = document.getElementById('jlt-kpi-status-value');
    if (value) kpi.push([Date.now(), value.textContent, status ? status.textContent : '']);
  }, 250);
};

const browser = await chromium.launch();
const page = await browser.newPage();
await page.addInitScript(probe);
await page.goto(url);
process.stdout.write('probe-ready\n');
await page.waitForFunction(() => window.__probe.state.ended, null, { timeout: 0, polling: 200 });
await page.waitForTimeout(3000);
writeFileSync(out, JSON.stringify(await page.evaluate(() => window.__probe)));
await browser.close();
