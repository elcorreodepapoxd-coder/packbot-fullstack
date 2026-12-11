import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, AlertCircle, ArrowDown, ArrowUp, Battery, Bug, CircleStop, Cpu, Disc3, Eraser,
  Gauge, Hand, Nfc, Pause, Play, Radar, RotateCw, Send, Speaker, Terminal, Wifi, WifiOff,
} from 'lucide-react';
import { api } from './services/api';
import { CategoryBadge, PageHeading } from './components/UI';

const LINE_THRESHOLD = 550;
const POLL_MS = 1000;
const MAX_LINES = 400;
const HISTORY = 60;

const TEST_GROUPS = [
  {
    title: 'Motors', note: 'Each test runs 3 s and stops by itself.', tests: [
      { cmd: 'TEST_FWD', label: 'Forward', icon: ArrowUp },
      { cmd: 'TEST_REV', label: 'Reverse', icon: ArrowDown },
      { cmd: 'TEST_MA', label: 'Motor A', icon: RotateCw },
      { cmd: 'TEST_MB', label: 'Motor B', icon: RotateCw },
      { cmd: 'TEST_STOP', label: 'Stop motors', icon: CircleStop, danger: true },
    ],
  },
  {
    title: 'Servos', note: 'Body, tray and barrier movements.', tests: [
      { cmd: 'TEST_BODY', label: 'Body turn', icon: RotateCw },
      { cmd: 'TEST_TRAY', label: 'Tilt tray', icon: Hand },
      { cmd: 'TEST_BARRIER', label: 'Barrier', icon: Hand },
      { cmd: 'TEST_UNLOAD', label: 'Full unload', icon: Disc3 },
    ],
  },
  {
    title: 'Peripherals', note: 'RFID reader and DFPlayer audio.', tests: [
      { cmd: 'TEST_RFID', label: 'Read RFID', icon: Nfc },
      { cmd: 'TEST_AUDIO', label: 'Next audio track', icon: Speaker },
    ],
  },
];

function ago(iso) {
  if (!iso) return 'no data';
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  return s < 2 ? 'now' : `${s} s ago`;
}

function describe(entry) {
  const d = entry.data || {};
  if (entry.source !== 'STM32') return entry.text || entry.state;
  switch (entry.state) {
    case 'SENSOR_DEBUG': return `IR L=${d.irLeft} R=${d.irRight} · tray=${d.tray === 0 ? 'package' : 'empty'} · dist=${d.distanceCm} cm`;
    case 'TEST_RFID': return `UID=${d.uid} VER=${d.ver} TX=${d.tx} IRQ=${d.irq} ERR=${d.err}`;
    case 'BATTERY': return `Battery ${Number(d.voltage || 0).toFixed(2)} V`;
    case 'CLASSIFY': return `CLASSIFY uid=${d.uid} request #${d.requestId}`;
    default: return d.type === 'CLASSIFY' ? `CLASSIFY uid=${d.uid} request #${d.requestId}` : entry.state;
  }
}

function tone(entry) {
  const s = entry.state || '';
  if (entry.source === 'WEB') return 'web';
  if (entry.source === 'ESP') return /fallo|ERROR/i.test(entry.text) ? 'bad' : 'esp';
  if (s.includes('ERROR') || s.includes('FAULT') || s === 'RFID_NOT_DETECTED') return 'bad';
  if (s.startsWith('TEST_') || s.startsWith('CLASSIFIED') || s === 'PROCESS_COMPLETED') return 'good';
  if (s === 'SENSOR_DEBUG' || s === 'BATTERY') return 'quiet';
  return 'stm';
}

function Sparkline({ values }) {
  if (values.length < 2) return <div className="dev-spark empty">Waiting for readings…</div>;
  const w = 240; const h = 46; const max = Math.max(60, ...values); const step = w / (HISTORY - 1);
  const offset = (HISTORY - values.length) * step;
  const pts = values.map((v, i) => `${(offset + i * step).toFixed(1)},${(h - 3 - (v / max) * (h - 6)).toFixed(1)}`).join(' ');
  return <svg className="dev-spark" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-label="Distance history"><polyline points={pts} /></svg>;
}

function Metric({ icon: Icon, label, value, unit, sub, state }) {
  return <div className={`dev-metric ${state || ''}`}><div className="dev-metric-head"><Icon size={14} /><span>{label}</span></div><strong>{value}<small>{unit}</small></strong><em>{sub}</em></div>;
}

export default function DevModePage({ onRegisterUid }) {
  const [entries, setEntries] = useState([]);
  const [info, setInfo] = useState({ latest: {}, queue: [], robotLinked: false, robotSyncAt: null });
  const [distances, setDistances] = useState([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');
  const [paused, setPaused] = useState(false);
  const [showSensors, setShowSensors] = useState(false);
  const [source, setSource] = useState('ALL');
  const [manual, setManual] = useState('');
  const [, setClock] = useState(0);
  const seqRef = useRef(0);
  const consoleRef = useRef(null);
  const pausedRef = useRef(false);
  pausedRef.current = paused;

  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const res = await api.get(`/robot/debug?after=${seqRef.current}`);
        if (!alive) return;
        const fresh = res.entries;
        seqRef.current = res.seq;
        if (res.reset) setEntries([]);
        if (fresh.length) {
          setEntries((prev) => [...(res.reset ? [] : prev), ...fresh].slice(-MAX_LINES));
          const d = fresh.filter((e) => e.state === 'SENSOR_DEBUG').map((e) => Number(e.data?.distanceCm) || 0);
          if (d.length) setDistances((prev) => [...prev, ...d].slice(-HISTORY));
        }
        setInfo(res);
        setError('');
      } catch (e) {
        if (alive) setError(e.message);
      }
    };
    tick();
    const t = setInterval(tick, POLL_MS);
    const c = setInterval(() => setClock((x) => x + 1), 1000);
    return () => { alive = false; clearInterval(t); clearInterval(c); };
  }, []);

  const visible = useMemo(() => entries.filter((e) =>
    (showSensors || (e.state !== 'SENSOR_DEBUG' && e.state !== 'BATTERY')) &&
    (source === 'ALL' || e.source === source)), [entries, showSensors, source]);

  useEffect(() => {
    if (!pausedRef.current && consoleRef.current) consoleRef.current.scrollTop = consoleRef.current.scrollHeight;
  }, [visible.length]);

  const send = async (command) => {
    setBusy(command); setNotice('');
    try {
      await api.post('/robot/debug/commands', { command });
      setNotice(`${command} queued — the ESP32 picks it up on its next sync (≈2 s).`);
    } catch (e) { setNotice(e.message); }
    finally { setBusy(''); }
  };
  const submitManual = (e) => { e.preventDefault(); const c = manual.trim().toUpperCase(); if (c) { send(c); setManual(''); } };
  const clearLog = async () => { try { await api.delete('/robot/debug'); setEntries([]); } catch (e) { setNotice(e.message); } };

  const s = info.latest?.sensors;
  const b = info.latest?.battery;
  const rfid = info.latest?.rfid;
  const linked = Boolean(info.robotLinked);
  const streaming = linked && s && Date.now() - new Date(s.at).getTime() < 5000;

  return <>
    <PageHeading eyebrow="OPERATIONS / DEVELOPER" title="Developer mode" description="Live STM32 and ESP32 telemetry, bench tests and RFID tag registration — the serial monitor, in the browser." action={<span className={`demo-tag ${linked ? 'connected' : ''}`}><i />{linked ? (streaming ? 'STREAMING LIVE' : 'ESP32 LINKED') : 'ESP32 NOT SYNCING'}</span>} />

    {!linked && <div className="robot-alert"><div className="alert-icon"><WifiOff size={18} /></div><div><strong>The ESP32 is not syncing with the API</strong><span>Power the robot and check Wi-Fi. Developer mode needs the ESP32 firmware with the /api/robot/sync endpoint. Last sync: {info.robotSyncAt ? new Date(info.robotSyncAt).toLocaleTimeString() : 'never'}.</span></div></div>}
    {linked && !streaming && <div className="info-banner"><Activity size={18} /><div><strong>Linked — waiting for sensor data</strong><span>The STM32 sends sensor readings once per second while it is idle (not during a sorting run).</span></div></div>}
    {error && <div className="api-error-banner"><AlertCircle size={16} /><span>{error}</span></div>}

    <section className="dev-metrics">
      <Metric icon={Radar} label="Ultrasonic" value={s ? (s.distanceCm || '—') : '—'} unit={s?.distanceCm ? ' cm' : ''} sub={s ? (s.distanceCm ? ago(s.at) : 'no echo') : 'no data'} state={s && !s.distanceCm ? 'bad' : ''} />
      <Metric icon={Gauge} label="IR left" value={s ? s.irLeft : '—'} unit="" sub={s ? (s.irLeft > LINE_THRESHOLD ? `above ${LINE_THRESHOLD}` : `below ${LINE_THRESHOLD}`) : 'no data'} />
      <Metric icon={Gauge} label="IR right" value={s ? s.irRight : '—'} unit="" sub={s ? (s.irRight > LINE_THRESHOLD ? `above ${LINE_THRESHOLD}` : `below ${LINE_THRESHOLD}`) : 'no data'} />
      <Metric icon={Disc3} label="Tray sensor" value={s ? (s.tray === 0 ? 'Package' : 'Empty') : '—'} unit="" sub={s ? `pin = ${s.tray}` : 'no data'} state={s?.tray === 0 ? 'ok' : ''} />
      <Metric icon={Battery} label="Battery" value={b ? b.voltage.toFixed(2) : '—'} unit={b ? ' V' : ''} sub={b ? (b.voltage < 6.4 ? 'LOW — charge soon' : ago(b.at)) : 'no data'} state={b && b.voltage < 6.4 ? 'bad' : b ? 'ok' : ''} />
      <Metric icon={Cpu} label="Robot state" value={info.latest?.state?.state || '—'} unit="" sub={info.latest?.state ? ago(info.latest.state.at) : 'no data'} />
    </section>

    <div className="dev-layout">
      <div className="dev-col">
        <section className="panel dev-panel">
          <div className="panel-heading"><div><h2>Distance history</h2><p>Last {HISTORY} ultrasonic readings · 0 = no echo</p></div><span className="event-count">{distances.length ? `${distances[distances.length - 1]} cm` : '—'}</span></div>
          <div className="dev-spark-wrap"><Sparkline values={distances} /></div>
        </section>

        <section className="panel dev-panel">
          <div className="panel-heading"><div><h2>Bench tests</h2><p>Sent through the API → ESP32 → STM32 (robot must be idle)</p></div>{info.queue?.length ? <span className="event-count">{info.queue.length} queued</span> : null}</div>
          <div className="dev-tests">
            {TEST_GROUPS.map((g) => <div className="dev-test-group" key={g.title}>
              <div className="dev-test-title"><strong>{g.title}</strong><span>{g.note}</span></div>
              <div className="dev-test-buttons">{g.tests.map(({ cmd, label, icon: Icon, danger }) =>
                <button key={cmd} className={`button ${danger ? 'danger-outline' : 'secondary'}`} disabled={!!busy || !linked} onClick={() => send(cmd)} title={cmd}><Icon size={14} />{busy === cmd ? 'Sending…' : label}</button>)}</div>
            </div>)}
          </div>
          <form className="dev-manual" onSubmit={submitManual}><Terminal size={14} /><input value={manual} onChange={(e) => setManual(e.target.value)} placeholder="Type a command, e.g. TEST_RFID" /><button className="button primary" type="submit" disabled={!manual.trim() || !!busy || !linked}><Send size={14} />Send</button></form>
          {notice && <div className="robot-notice">{notice}</div>}
        </section>

        <section className="panel dev-panel">
          <div className="panel-heading"><div><h2>RFID tag</h2><p>Last TEST_RFID result · use it to register real tags</p></div><button className="button secondary" disabled={!!busy || !linked} onClick={() => send('TEST_RFID')}><Nfc size={14} />Read tag</button></div>
          <div className="dev-rfid">
            {!rfid ? <p className="muted">Place a tag on the reader and press “Read tag”.</p> : rfid.uid === 'NONE'
              ? <div className="dev-rfid-row"><span className="uid-chip">NO TAG</span><span className="muted">VER={rfid.ver} TX={rfid.tx} IRQ={rfid.irq} ERR={rfid.err} · {ago(rfid.at)}</span></div>
              : <>
                <div className="dev-rfid-row"><span className="uid-chip big">{rfid.uid}</span><span className="muted">{ago(rfid.at)}</span></div>
                {rfid.registered
                  ? <div className="dev-rfid-row"><span>Registered as package <strong>{rfid.registered.packageId}</strong></span><CategoryBadge category={rfid.registered.category} /></div>
                  : <div className="dev-rfid-row"><span className="dev-warn">Not registered — the robot will reject it.</span><button className="button primary" onClick={() => onRegisterUid(rfid.uid)}>Register this tag</button></div>}
              </>}
          </div>
        </section>
      </div>

      <section className="panel dev-panel dev-console-panel">
        <div className="panel-heading">
          <div><h2>Live console</h2><p>Everything the serial monitor showed, from STM32, ESP32 and this panel</p></div>
          <div className="dev-console-tools">
            <select value={source} onChange={(e) => setSource(e.target.value)} aria-label="Source filter"><option value="ALL">All sources</option><option value="STM32">STM32</option><option value="ESP">ESP32</option><option value="WEB">Web</option></select>
            <label className="dev-check"><input type="checkbox" checked={showSensors} onChange={(e) => setShowSensors(e.target.checked)} />Sensor lines</label>
            <button className="icon-button" title={paused ? 'Resume auto-scroll' : 'Pause auto-scroll'} onClick={() => setPaused(!paused)}>{paused ? <Play size={15} /> : <Pause size={15} />}</button>
            <button className="icon-button" title="Clear console" onClick={clearLog}><Eraser size={15} /></button>
          </div>
        </div>
        <div className="dev-console" ref={consoleRef}>
          {visible.length ? visible.map((e) => <div key={e.seq} className={`dev-line ${tone(e)}`}>
            <time>{new Date(e.at).toLocaleTimeString([], { hour12: false })}</time>
            <b>{e.source === 'ESP' ? 'ESP32' : e.source}</b>
            <span>{describe(e)}</span>
          </div>) : <div className="dev-empty"><Bug size={18} /><span>{linked ? 'No messages yet. Run a test or enable “Sensor lines”.' : 'Waiting for the ESP32…'}</span></div>}
        </div>
        <div className="dev-console-foot"><span>{linked ? <><Wifi size={12} /> last sync {ago(info.robotSyncAt)}</> : <><WifiOff size={12} /> not syncing</>}</span><span>{visible.length} lines</span></div>
      </section>
    </div>
  </>;
}
