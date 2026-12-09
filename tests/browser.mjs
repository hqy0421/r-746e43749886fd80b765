import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { startDesk } from '../origin/server.mjs';
import { decodePng } from '../imaging/png.mjs';
import { fitCrop, focusCrop } from '../plan/layout.mjs';
import { sourceCoordinate } from '../measure/pixels.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const chrome = [
  process.env.DESK_BROWSER,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
].find(path => path && existsSync(path));
assert.ok(chrome, 'Set DESK_BROWSER to a local Chrome or Edge executable');

async function until(read, label, ms = 12000) {
  const deadline = Date.now() + ms;
  let issue;
  do {
    try {
      const value = await read();
      if (value) return value;
    } catch (error) {
      issue = error;
    }
    await wait(75);
  } while (Date.now() < deadline);
  throw new Error('Timed out: ' + label, { cause: issue });
}

function openProtocol(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const outstanding = new Map();
    const observed = new Map();
    let id = 0;
    socket.addEventListener('error', reject, { once: true });
    socket.addEventListener('message', event => {
      const update = JSON.parse(event.data);
      if (update.method) {
        observed.get(update.method)?.(update.params);
        return;
      }
      const request = outstanding.get(update.id);
      if (!request) return;
      outstanding.delete(update.id);
      clearTimeout(request.timer);
      if (update.error) request.reject(new Error(JSON.stringify(update.error)));
      else request.resolve(update.result);
    });
    socket.addEventListener('close', () => {
      for (const request of outstanding.values()) {
        clearTimeout(request.timer);
        request.reject(new Error('Chromium connection closed'));
      }
      outstanding.clear();
    });
    socket.addEventListener('open', () => resolve({
      close: () => socket.close(),
      observe: (method, listener) => observed.set(method, listener),
      send(method, params = {}) {
        return new Promise((resolve, reject) => {
          const key = ++id;
          const timer = setTimeout(() => {
            outstanding.delete(key);
            reject(new Error('Protocol timeout: ' + method));
          }, 12000);
          outstanding.set(key, { resolve, reject, timer });
          socket.send(JSON.stringify({ id: key, method, params }));
        });
      }
    }), { once: true });
  });
}

function focusPointOnCanvas(variant, backing, focus) {
  const crop = focusCrop(variant.width, variant.height, backing.width, backing.height, focus);
  assert.ok(crop, 'scenario variant must hold the focus');
  const u = focus.u + focus.w / 2;
  const v = focus.v + focus.h / 2;
  return {
    crop,
    source: { x: u * variant.width, y: v * variant.height },
    point: {
      x: Math.floor((u * variant.width - crop.x) / crop.w * backing.width),
      y: Math.floor((v * variant.height - crop.y) / crop.h * backing.height)
    }
  };
}

function platePixelRange(plate, cx, cy, radius) {
  const min = [255, 255, 255];
  const max = [0, 0, 0];
  for (let y = Math.max(0, cy - radius); y <= Math.min(plate.height - 1, cy + radius); y += 1) {
    for (let x = Math.max(0, cx - radius); x <= Math.min(plate.width - 1, cx + radius); x += 1) {
      const i = (y * plate.width + x) * plate.channels;
      for (let c = 0; c < 3; c += 1) {
        min[c] = Math.min(min[c], plate.pixels[i + c]);
        max[c] = Math.max(max[c], plate.pixels[i + c]);
      }
    }
  }
  return { min, max };
}

function withinRange(pixel, range, slack = 2) {
  return pixel.slice(0, 3).every((value, c) => value >= range.min[c] - slack && value <= range.max[c] + slack);
}

function proofPixel(image, x, y) {
  const i = (y * image.width + x) * image.channels;
  return Array.from(image.pixels.subarray(i, i + 3));
}

async function readPlate(deskCatalog, sceneId, width) {
  const asset = deskCatalog.assets.find(item => item.id === sceneId);
  const variant = asset.candidates.find(item => item.width === width);
  const png = await readFile(new URL('../.build' + variant.path, import.meta.url));
  return { variant, focus: asset.focus, plate: decodePng(png) };
}

function expectedReceipt(variant, backing, crop) {
  return {
    width: variant.width,
    height: variant.height,
    naturalWidth: variant.width,
    naturalHeight: variant.height,
    rasterWidth: backing.width,
    rasterHeight: backing.height,
    crop
  };
}

const temporary = await mkdtemp(join(source, '.browser-'));
let child;
let protocol;
let desk;
let log = '';
try {
  desk = await startDesk();
  child = spawn(chrome, [
    '--headless=new',
    '--remote-debugging-port=0',
    '--user-data-dir=' + temporary,
    '--no-first-run',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-sync',
    '--no-proxy-server',
    'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  child.stderr.on('data', buffer => { log = (log + String(buffer)).slice(-4000); });
  const port = await until(
    async () => (await readFile(join(temporary, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0],
    'Chromium listening'
  );
  const base = 'http://127.0.0.1:' + port;
  const version = await (await fetch(base + '/json/version')).json();
  const targets = await (await fetch(base + '/json/list')).json();
  protocol = await openProtocol(targets.find(item => item.type === 'page').webSocketDebuggerUrl);
  const send = (method, params) => protocol.send(method, params);
  let slowRequest = null;
  await send('Network.enable');
  protocol.observe('Network.requestWillBeSent', event => {
    if (event.request.url.startsWith(desk.url + '/plates/') && event.request.url.includes('line=radio')) {
      slowRequest ??= event.request.url;
    }
  });

  async function evaluate(fn, ...args) {
    const expression = '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')';
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  }

  async function navigate(dpr) {
    await send('Emulation.setDeviceMetricsOverride', { width: 1260, height: 940, deviceScaleFactor: dpr, mobile: false });
    await send('Page.navigate', { url: desk.url });
    await until(() => evaluate(() => !!document.querySelector('form.settings')), 'desk startup');
  }

  async function start(line, width = 300, parallel = 2, spread = 'feature') {
    return evaluate((lineName, width, parallel, spread) => {
      performance.clearResourceTimings();
      const form = document.querySelector('form.settings');
      form.elements.line.value = lineName;
      form.elements.width.value = String(width);
      form.elements.parallel.value = String(parallel);
      form.elements.spread.value = spread;
      form.requestSubmit();
    }, line, width, parallel, spread);
  }

  async function canvasPixel(figure, x, y) {
    return evaluate((figure, x, y) => {
      const canvas = document.querySelectorAll('.spread figure canvas')[figure];
      return Array.from(canvas.getContext('2d').getImageData(x, y, 1, 1).data);
    }, figure, x, y);
  }

  async function downloadProof() {
    const before = await readdir(temporary);
    await evaluate(() => document.getElementById('proof').click());
    return until(async () => {
      const name = (await readdir(temporary)).find(file =>
        /^image-proof-.*\.png$/.test(file) && !before.includes(file));
      return name && readFile(join(temporary, name));
    }, 'completed proof PNG');
  }

  async function readRun(line = 'clear') {
    await until(() => evaluate(() => !!document.querySelector('.waterfall')
      && document.querySelector('.settings button.quiet').disabled), 'finished report');
    const page = await evaluate(line => {
      const rows = performance.getEntriesByType('resource')
        .filter(row => {
          const url = new URL(row.name);
          return url.pathname.startsWith('/plates/') && url.searchParams.get('line') === line;
        })
        .map(row => row.toJSON());
      const slots = Array.from(document.querySelectorAll('.spread figure')).map(view => {
        const canvas = view.querySelector('canvas');
        const pixel = Array.from(canvas.getContext('2d').getImageData(12, 12, 1, 1).data);
        return { width: canvas.width, height: canvas.height, pixel, caption: view.textContent };
      });
      const eventsTable = Array.from(document.querySelectorAll('#results details'))
        .find(details => details.querySelector('summary').textContent === '提交时序');
      const events = Array.from(eventsTable.querySelectorAll('tbody tr'),
        row => Array.from(row.cells, cell => cell.textContent));
      const decode = Array.from(document.querySelectorAll('#results details'))
        .find(details => details.querySelector('summary').textContent === '原生候选与解码');
      return {
        dpr: devicePixelRatio,
        state: document.getElementById('run-state').textContent,
        save: !document.getElementById('proof').disabled,
        metrics: Array.from(document.querySelectorAll('#results .metric-value'), node => node.textContent),
        rows, slots, events,
        decode: Array.from(decode.querySelectorAll('tbody tr'),
          row => Array.from(row.cells, cell => cell.textContent))
      };
    }, line);
    const current = page.rows.at(-1);
    assert.ok(current, 'at least one measured PNG transfer');
    const run = new URL(current.name).searchParams.get('run');
    const receipts = await (await fetch(desk.url + '/api/receipts?run=' + run)).json();
    return { ...page, receipts };
  }

  const evidence = { browser: version.Browser, userAgent: version['User-Agent'], executable: chrome, cases: {} };
  const deskCatalog = await (await fetch(desk.url + '/api/catalog')).json();
  const leadWidth = sample => Number(sample.slots[0].caption.match(/(\d+)w$/)[1]);
  await navigate(1);
  await start('clear');
  const clear = await readRun();
  assert.ok(clear.save);
  assert.ok(clear.rows.some(row => row.transferSize > 0 && row.encodedBodySize > 0));
  assert.ok(clear.events.findIndex(row => row[2] === 'decoded') < clear.events.findIndex(row => row[2] === 'printed'));
  assert.ok(clear.events.findIndex(row => row[2] === 'frame') > clear.events.findLastIndex(row => row[2] === 'printed' && ['lead','inset'].includes(row[1])));
  assert.ok(clear.slots.every(slot => slot.pixel[3] === 255 && /w$/.test(slot.caption)));
  assert.ok(clear.decode.some(row => row[0] === 'lead' && row[1] === 'srcset' && row[6] === 'decoded'));
  evidence.cases.clearDpr1 = clear;

  const leadAsset = await readPlate(deskCatalog, 'estuary', leadWidth(clear));
  const leadFocus = focusPointOnCanvas(leadAsset.variant, clear.slots[0], leadAsset.focus);
  const centered = fitCrop(leadAsset.variant.width, leadAsset.variant.height, clear.slots[0].width, clear.slots[0].height);
  assert.ok(leadFocus.crop.y < centered.y, 'banner crop moved up to keep the focus on the canvas');
  assert.ok(leadFocus.crop.y <= leadAsset.focus.v * leadAsset.variant.height + 1e-6);
  const leadPixel = await canvasPixel(0, leadFocus.point.x, leadFocus.point.y);
  const leadSource = sourceCoordinate(expectedReceipt(leadAsset.variant, clear.slots[0], leadFocus.crop), leadFocus.point);
  assert.ok(Math.abs(leadSource.x - leadFocus.source.x) <= 2 && Math.abs(leadSource.y - leadFocus.source.y) <= 2,
    'color sampling points at the focus terrain');
  assert.ok(withinRange(leadPixel, platePixelRange(leadAsset.plate, leadSource.x, leadSource.y, 3)),
    'canvas shows the focus terrain at the mapped position');

  const over = process.argv.indexOf('--evidence');
  if (over >= 0) {
    const capture = await send('Page.captureScreenshot', { format: 'png' });
    const screenshot = resolve(process.argv[over + 1], '..', 'browser-desk.png');
    await writeFile(screenshot, Buffer.from(capture.data, 'base64'));
  }
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: temporary });
  const proof = await downloadProof();
  assert.equal(proof.readUInt32BE(16), clear.slots[0].width);
  assert.ok(proof.readUInt32BE(20) > clear.slots[0].height);
  const proofImage = decodePng(proof);
  assert.deepEqual(proofPixel(proofImage, leadFocus.point.x, leadFocus.point.y), leadPixel.slice(0, 3),
    'downloaded proof PNG contains the focus terrain pixels');
  evidence.proof = { width: proof.readUInt32BE(16), height: proof.readUInt32BE(20), bytes: proof.length };
  if (over >= 0) await writeFile(resolve(process.argv[over + 1], '..', 'sample-proof.png'), proof);

  await navigate(2);
  await start('clear');
  const density = await readRun();
  assert.ok(leadWidth(density) > leadWidth(clear));
  assert.equal(density.slots[0].width, 2 * clear.slots[0].width);
  evidence.cases.clearDpr2 = density;

  await start('shelf');
  const rescue = await readRun('shelf');
  assert.ok(!rescue.save, 'no proof while a required slot cannot hold the focus at canvas density');
  assert.match(rescue.slots[0].caption, /缺片/);
  assert.match(rescue.slots[1].caption, /\d+w$/);
  assert.equal(rescue.events.filter(row => row[2] === 'missing').length, 1);
  const leadReceipts = rescue.receipts.filter(row => row.slot === 'lead');
  assert.ok(leadReceipts.length >= 2 && leadReceipts.every(row => row.status === 404));
  assert.ok(leadReceipts.every(row => /-(640|960)\.png$/.test(row.path)),
    'small plates below canvas density are never requested');
  evidence.cases.shelf = rescue;

  await start('closed');
  const closed = await readRun('closed');
  assert.ok(!closed.save);
  assert.ok(closed.events.filter(row => row[2] === 'missing').length === 3);
  assert.ok(closed.receipts.every(row => row.status === 404));
  evidence.cases.closed = closed;

  await start('radio', 700);
  const old = await until(() => slowRequest, 'slow image request');
  const oldRun = new URL(old).searchParams.get('run');
  const cancelledUrl = desk.url + '/api/receipts?run=' + oldRun;
  await until(async () => (await (await fetch(cancelledUrl)).json())
    .some(row => row.outcome === 'writing' && row.written > 0), 'partial slow image response');
  await start('clear', 420, 1, 'strip');
  const switched = await readRun();
  assert.ok(switched.save);
  assert.ok(switched.slots[0].caption.startsWith('西幅'));
  assert.ok(switched.receipts.every(row => row.run !== oldRun));
  const cancelled = await until(async () => {
    const entries = await (await fetch(cancelledUrl)).json();
    return entries.some(row => row.outcome === 'closed' && row.written > 0) && entries;
  }, 'cancelled partial response receipt');
  evidence.cases.switched = switched;
  evidence.cases.cancelledReceipts = cancelled;

  await start('clear', 352, 2, 'proof');
  const sameScene = await readRun();
  sameScene.pixelComparison = await evaluate(() => {
    const comparison = Array.from(document.querySelectorAll('#results details'))
      .find(details => details.querySelector('summary').textContent === '同景落图对照');
    comparison.open = true;
    comparison.querySelector('button').click();
    return comparison.querySelector('output').textContent;
  });
  assert.ok(sameScene.save);
  assert.match(sameScene.pixelComparison, /RGB 平均差/);
  assert.ok(sameScene.slots[0].width > sameScene.slots[1].width);
  evidence.cases.sameScene = sameScene;

  await navigate(1);
  await start('shelf', 256, 2, 'strip');
  const shelfSmall = await readRun('shelf');
  assert.ok(shelfSmall.save);
  assert.ok(shelfSmall.slots[0].caption.startsWith('西幅'));
  assert.match(shelfSmall.slots[0].caption, /192w$/, 'small plate lands when it covers the canvas');
  assert.ok(shelfSmall.receipts.every(row => row.status === 200));
  const westAsset = await readPlate(deskCatalog, 'estuary', leadWidth(shelfSmall));
  const westFocus = focusPointOnCanvas(westAsset.variant, shelfSmall.slots[0], westAsset.focus);
  const picked = await evaluate((x, y) => {
    const canvas = document.querySelector('.spread figure canvas');
    const rect = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new MouseEvent('click', {
      clientX: rect.left + (x + 0.5) / canvas.width * rect.width,
      clientY: rect.top + (y + 0.5) / canvas.height * rect.height,
      bubbles: true
    }));
    return document.querySelector('#inspection output').textContent;
  }, westFocus.point.x, westFocus.point.y);
  const pickedSource = picked.match(/源约 \((\d+), (\d+)\)/);
  assert.ok(pickedSource, 'inspector reported a source coordinate: ' + picked);
  assert.ok(Math.abs(Number(pickedSource[1]) - westFocus.source.x) <= 2
    && Math.abs(Number(pickedSource[2]) - westFocus.source.y) <= 2,
    'color sampling points at the focus terrain of the small plate: ' + picked);
  const westPixel = await canvasPixel(0, westFocus.point.x, westFocus.point.y);
  const westSource = sourceCoordinate(expectedReceipt(westAsset.variant, shelfSmall.slots[0], westFocus.crop), westFocus.point);
  assert.ok(withinRange(westPixel, platePixelRange(westAsset.plate, westSource.x, westSource.y, 3)),
    'small-plate canvas shows the focus terrain at the mapped position');
  const smallProof = decodePng(await downloadProof());
  assert.deepEqual(proofPixel(smallProof, westFocus.point.x, westFocus.point.y), westPixel.slice(0, 3),
    'downloaded proof PNG contains the small-plate focus pixels');
  evidence.cases.shelfSmall = shelfSmall;

  if (over >= 0) {
    await writeFile(resolve(process.argv[over + 1]), JSON.stringify(evidence, null, 2) + '\n');
  }
  console.log('Chromium', evidence.browser, 'passed 7 runs, partial cancellation and two actual PNG downloads');
} catch (error) {
  if (log) console.error(log);
  throw error;
} finally {
  protocol?.close();
  if (child && child.exitCode === null) {
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill();
    await Promise.race([exited, wait(1500)]);
  }
  await desk?.close();
  await rm(temporary, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
}
