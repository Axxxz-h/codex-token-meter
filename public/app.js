import { liquidGlass } from './glass.js';

const byId = id => document.getElementById(id);
const numbers = new Intl.NumberFormat('zh-CN');
const rateFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
const rate = value => Number.isFinite(value) ? rateFormat.format(value) : '—';
const elapsedText = seconds => {
  const s = Math.max(0, Math.floor(seconds));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
};
const statuses = {
  waiting: '等待任务', running: '运行中', completed: '已完成',
  cancelled: '已取消', failed: '任务失败',
};
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
const token = new URLSearchParams(location.search).get('token');
const connection = byId('connection');

// Numbers glide to their new value instead of jumping; the glass pulses where a value changed.
const counters = new Map();
function setCounter(el, value, format) {
  if (!Number.isFinite(value)) {
    const running = counters.get(el);
    if (running && running.raf) cancelAnimationFrame(running.raf);
    counters.delete(el);
    el.textContent = '—';
    return;
  }
  let counter = counters.get(el);
  if (!counter) {
    counter = { shown: value, target: value, raf: 0, format };
    counters.set(el, counter);
    el.textContent = format(value);
    return;
  }
  if (counter.target === value && !counter.raf) return;
  counter.target = value;
  counter.format = format;
  if (reduceMotion.matches) {
    if (counter.raf) { cancelAnimationFrame(counter.raf); counter.raf = 0; }
    counter.shown = value;
    el.textContent = format(value);
    return;
  }
  if (counter.raf) return;
  let last = performance.now();
  const tick = now => {
    const dt = Math.min((now - last) / 1000, 1 / 20);
    last = now;
    const k = 1 - Math.exp(-dt * 9);
    counter.shown += (counter.target - counter.shown) * k;
    const epsilon = Math.abs(counter.target) * 0.0008 + 0.004;
    if (Math.abs(counter.target - counter.shown) <= epsilon) {
      counter.shown = counter.target;
      counter.raf = 0;
      el.textContent = format(counter.target);
      return;
    }
    el.textContent = format(counter.shown);
    counter.raf = requestAnimationFrame(tick);
  };
  counter.raf = requestAnimationFrame(tick);
}

const previous = new Map();
function update(key, el, value, format) {
  const had = previous.has(key);
  const old = previous.get(key);
  previous.set(key, value);
  setCounter(el, value, format);
  if (had && old !== value && Number.isFinite(value)) liquidGlass.pulse(el);
}

const disclosure = document.querySelector('.details-heading');
disclosure.addEventListener('click', () => {
  const body = byId('provenance');
  body.hidden = !body.hidden;
  disclosure.setAttribute('aria-expanded', String(!body.hidden));
  liquidGlass.invalidate();
});

function show(snapshot) {
  const hasUsage = snapshot.hasUsage;
  byId('status').textContent = statuses[snapshot.status] || '等待任务';
  byId('status').dataset.state = snapshot.status;
  update('total', byId('total-rate'), snapshot.averageTotalTokensPerSecond, rate);
  update('output', byId('output-average'), snapshot.averageOutputTokensPerSecond, rate);
  byId('live-rate').textContent = snapshot.outputRateAvailable
    ? rate(snapshot.outputTokensPerSecond) + ' tokens/s' : '暂无实时计数';
  update('input', byId('input-count'), hasUsage ? snapshot.inputTokens : NaN, numbers.format);
  update('output-count', byId('output-count'), hasUsage ? snapshot.outputTokens : NaN, numbers.format);
  update('cache', byId('cache-count'), hasUsage ? snapshot.cachedInputTokens : NaN, numbers.format);
  setCounter(byId('elapsed'), snapshot.taskId ? Math.max(0, snapshot.elapsedSeconds) : NaN, elapsedText);
  const ratio = byId('ratio');
  const total = snapshot.totalTokens;
  ratio.hidden = !hasUsage || !(total > 0);
  ratio.value = ratio.hidden ? 0 : snapshot.inputTokens / total;
  const percent = Math.round(ratio.value * 100);
  ratio.title = '输入 ' + percent + '% · 输出 ' + (100 - percent) + '%';
  byId('thread').textContent = snapshot.threadId || '等待会话元数据';
  byId('task').textContent = snapshot.taskId || '—';
  byId('last-update').textContent = snapshot.lastUpdatedAt === null ? '尚未收到用量'
    : new Date(snapshot.lastUpdatedAt).toLocaleTimeString('zh-CN', { hour12: false });
  byId('source-file').textContent = snapshot.source.file || '等待会话文件';
  byId('source-note').textContent = snapshot.source.note;
  byId('reasoning-note').textContent = snapshot.reasoningIncluded === true
    ? '输出计数包含推理 token；缓存输入已包含在输入中，不会重复相加。'
    : snapshot.reasoningIncluded === false
      ? '数据源注明输出不含推理 token；缓存输入不会重复相加。'
      : '数据源尚未确认推理 token 的统计范围。';
  const freshness = byId('freshness');
  freshness.textContent = snapshot.stale ? '等待新快照'
    : snapshot.hasUsage ? '真实用量快照' : '等待用量';
  freshness.dataset.stale = String(snapshot.stale);
  const warnings = [];
  if (snapshot.partial) warnings.push('计数曾重置或历史不完整；当前只显示可核实的用量。');
  if (snapshot.source.skippedLines) warnings.push('有记录未能解析，用量可能不完整。');
  if (snapshot.source.selection === 'latest') {
    warnings.push('启动时选择了最新会话，已固定跟踪。请核对会话标识；不会自动切到其他聊天。');
  }
  if (['missing', 'error'].includes(snapshot.source.status)) warnings.push(snapshot.source.note);
  byId('warning').hidden = warnings.length === 0;
  byId('warning').textContent = warnings.join(' ');
  connection.textContent = snapshot.source.status === 'watching'
    ? '已连接本机服务 · 每秒刷新' : snapshot.source.note;
  connection.dataset.connected = String(snapshot.source.status === 'watching');
}

if (!token) {
  connection.textContent = '请使用启动终端打印的完整面板链接，链接末尾需包含本地访问参数。';
} else {
  const stream = new EventSource('/events?token=' + encodeURIComponent(token));
  stream.addEventListener('snapshot', event => {
    try { show(JSON.parse(event.data)); }
    catch { connection.textContent = '收到无法识别的数据，请检查服务版本。'; }
  });
  stream.onerror = () => {
    connection.textContent = '本机服务连接中断，正在重连；当前数值是最后收到的快照。';
    connection.dataset.connected = 'false';
    byId('freshness').textContent = '连接已断开';
    byId('freshness').dataset.stale = 'true';
  };
}