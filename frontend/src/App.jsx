import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, AlertCircle, ArrowDownRight, ArrowRight, ArrowUpRight, Boxes, Check,
  CheckCircle2, ChevronDown, CircleHelp, Clock3, Command, Cpu, Download, LayoutDashboard,
  ListFilter, LogOut, Menu, MoreHorizontal, Package, PackageCheck, PackagePlus, Play,
  Plus, Radio, Search, Settings2, ShieldCheck, Square, Tag, Trash2, Truck, UserRound,
  Users, Wifi, WifiOff, X, Zap,
} from 'lucide-react';
import { CATEGORIES } from './data/seed';
import { api, getAuthToken, setAuthToken } from './services/api';
import { CategoryBadge, EmptyState, Field, Modal, PageHeading, PrimaryButton, SearchBox, StatCard, StatusBadge } from './components/UI';
import DevModePage from './DevMode';

const currentTime = () => new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const makeId = (prefix) => `${prefix}-${Date.now().toString(36).toUpperCase()}`;
const emptyData = () => ({ products: [], packages: [], users: [], processes: [], events: [], robot: { status: 'OFFLINE', lastSeen: '—', connection: 'OFFLINE' } });

function productPayload(item) {
  return { id: item.id, sku: item.sku, name: item.name, category: item.category, description: item.description || '', stock: Number(item.stock) || 0 };
}
function packagePayload(item) {
  return { id: item.id, rfidUid: item.rfid, productIds: item.productIds };
}
function userPayload(item, includePassword = false) {
  const value = { id: item.id, name: item.name, email: item.email, role: item.role, status: item.status || 'ACTIVE' };
  if (includePassword && item.password) value.password = item.password;
  return value;
}

async function syncCollection(resource, before, after) {
  const beforeById = new Map(before.map((item) => [item.id, item]));
  const afterById = new Map(after.map((item) => [item.id, item]));
  const serialize = resource === 'products' ? productPayload : resource === 'packages' ? packagePayload : userPayload;
  for (const item of before) {
    if (!afterById.has(item.id)) await api.delete(`/${resource}/${encodeURIComponent(item.id)}`);
  }
  for (const item of after) {
    const previous = beforeById.get(item.id);
    if (!previous) {
      await api.post(`/${resource}`, serialize(item, true));
    } else if (JSON.stringify(previous) !== JSON.stringify(item)) {
      const payload = serialize(item, false);
      await api.put(`/${resource}/${encodeURIComponent(item.id)}`, payload);
    }
  }
}

function usePackbotData(isAdmin) {
  const [data, setDataState] = useState(emptyData);
  const [loading, setLoading] = useState(true);
  const [syncError, setSyncError] = useState('');
  const dataRef = useRef(data);
  const queueRef = useRef(Promise.resolve());

  const refresh = React.useCallback(async () => {
    const [products, packages, processes, robot] = await Promise.all([
      api.get('/products'), api.get('/packages'), api.get('/processes'), api.get('/robot/status'),
    ]);
    const [users, events] = isAdmin
      ? await Promise.all([api.get('/users'), api.get('/robot/events?limit=80')])
      : [[], []];
    const next = {
      products, packages, users, processes, events,
      robot: {
        status: robot.status,
        processRunning: Boolean(robot.processRunning),
        processQueued: Boolean(robot.processQueued),
        activeProcessId: robot.activeProcessId,
        lastSeen: robot.lastSeen ? new Date(robot.lastSeen).toLocaleTimeString() : '—',
        connection: robot.online ? 'ONLINE' : 'OFFLINE',
        lastState: robot.lastState,
        batteryVoltage: robot.batteryVoltage,
      },
    };
    dataRef.current = next;
    setDataState(next);
    setSyncError('');
    return next;
  }, [isAdmin]);

  React.useEffect(() => {
    let active = true;
    setLoading(true);
    refresh().catch((error) => { if (active) setSyncError(error.message); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [refresh]);

  const setData = (updater) => {
    const previous = dataRef.current;
    const next = typeof updater === 'function' ? updater(previous) : updater;
    dataRef.current = next;
    setDataState(next);
    const jobs = ['products', 'packages', ...(isAdmin ? ['users'] : [])]
      .filter((key) => JSON.stringify(previous[key]) !== JSON.stringify(next[key]));
    if (!jobs.length) return;
    queueRef.current = queueRef.current.then(async () => {
      for (const key of jobs) await syncCollection(key, previous[key] || [], next[key] || []);
      await refresh();
    }).catch(async (error) => {
      setSyncError(error.message);
      try { await refresh(); } catch { /* keep the original API error visible */ }
    });
  };

  return { data, setData, loading, syncError, refresh };
}

const navItems = [
  { id: 'dashboard', label: 'Overview', icon: LayoutDashboard, group: 'WORKSPACE' },
  { id: 'products', label: 'Products', icon: Tag, group: 'INVENTORY' },
  { id: 'packages', label: 'Packages', icon: Package, group: 'INVENTORY' },
  { id: 'processes', label: 'Processes', icon: Activity, group: 'OPERATIONS' },
  { id: 'robot', label: 'Robot control', icon: Cpu, group: 'OPERATIONS', admin: true },
  { id: 'developer', label: 'Developer mode', icon: Command, group: 'OPERATIONS', admin: true },
  { id: 'users', label: 'Users', icon: Users, group: 'ADMINISTRATION', admin: true },
];

function Sidebar({ active, setActive, role, user, mobileOpen, setMobileOpen, onLogout }) {
  const grouped = ['WORKSPACE', 'INVENTORY', 'OPERATIONS', 'ADMINISTRATION'];
  const initials = (user?.name || 'PackBot').split(' ').map((x) => x[0]).slice(0, 2).join('').toUpperCase();
  return <>
    {mobileOpen && <div className="sidebar-scrim" onClick={() => setMobileOpen(false)} />}
    <aside className={`sidebar ${mobileOpen ? 'mobile-open' : ''}`}>
      <div className="brand"><div className="brand-mark"><Boxes size={21} strokeWidth={2.2} /></div><div><strong>PackBot</strong><span>WAREHOUSE SYSTEM</span></div><button className="sidebar-close icon-button" onClick={() => setMobileOpen(false)}><X size={18} /></button></div>
      <div className="workspace-switch"><div className="workspace-avatar">PB</div><div><strong>PackBot Warehouse</strong><span>Operations workspace</span></div><ChevronDown size={14} /></div>
      <nav className="side-nav">
        {grouped.map((group) => {
          const items = navItems.filter((item) => item.group === group && (!item.admin || role === 'Administrator'));
          if (!items.length) return null;
          return <div className="nav-group" key={group}><div className="nav-label">{group}</div>{items.map(({ id, label, icon: Icon }) => <button key={id} className={`nav-link ${active === id ? 'active' : ''}`} onClick={() => { setActive(id); setMobileOpen(false); }}><Icon size={17} /><span>{label}</span>{id === 'robot' && <span className="nav-live-dot" />}</button>)}</div>;
        })}
      </nav>
      <div className="sidebar-bottom">
        <div className="help-card"><div className="help-icon"><CircleHelp size={16} /></div><div><strong>PackBot API</strong><span>Authenticated session</span></div><ShieldCheck size={14} /></div>
        <div className="profile-row"><div className="profile-avatar">{initials}</div><div className="profile-details"><strong>{user?.name || 'User'}</strong><span>{role}</span></div><button className="icon-button profile-menu" title="Sign out" onClick={onLogout}><LogOut size={17} /></button></div>
        <button className="role-switch" type="button" onClick={onLogout}><span>Sign out</span><LogOut size={14} /></button>
      </div>
    </aside>
  </>;
}

function Topbar({ title, onMenu, user }) {
  const initials = (user?.name || 'PB').split(' ').map((x) => x[0]).slice(0, 2).join('').toUpperCase();
  return <header className="topbar"><div className="topbar-left"><button className="mobile-menu icon-button" onClick={onMenu}><Menu size={20} /></button><div className="breadcrumb">PackBot <span>/</span> <strong>{title}</strong></div></div><div className="topbar-right"><div className="environment-pill"><span /> LIVE API</div><button className="top-icon" title="Activity"><Activity size={17} /><i /></button><div className="top-user"><div className="mini-avatar">{initials}</div><span>{user?.name || 'User'}</span><ChevronDown size={14} /></div></div></header>;
}

function Dashboard({ data, setActive, role, user }) {
  const completed = data.processes.filter((p) => p.status === 'COMPLETED');
  const packageCount = data.packages.length;
  const totalSorted = data.processes.reduce((sum, p) => sum + (p.packages || 0), 0);
  const categoryCounts = CATEGORIES.map((category) => ({ category, count: data.packages.filter((p) => p.category === category).length }));
  const latestProcesses = data.processes.slice(0, 4);
  const max = Math.max(1, ...categoryCounts.map((x) => x.count));
  return <>
    <PageHeading eyebrow="WORKSPACE / OVERVIEW" title={`Good morning, ${(user?.name || 'there').split(' ')[0]}`} description="Here's what's happening across your sorting operation today." action={<div className="heading-date"><Clock3 size={15} />{new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric' })}</div>} />
    <div className="welcome-strip"><div className="welcome-symbol"><Zap size={20} /></div><div><strong>Your warehouse is ready to go</strong><span>Inventory and process records are synchronized with the PackBot server.</span></div><button onClick={() => setActive(role === 'Administrator' ? 'robot' : 'packages')}> {role === 'Administrator' ? 'Open robot control' : 'View packages'} <ArrowRight size={15} /></button></div>
    <div className="stats-grid">
      <StatCard label="Registered packages" value={packageCount.toString()} note="Unique RFID identifiers" icon={Package} color="blue" />
      <StatCard label="Products in catalog" value={data.products.length.toString()} note="Across 3 categories" icon={Tag} color="violet" />
      <StatCard label="Packages sorted" value={totalSorted.toString()} note={`${completed.length} completed processes`} icon={PackageCheck} color="green" />
      <StatCard label="Robot status" value={data.robot.processQueued ? 'Starting' : data.robot.status === 'RUNNING' ? 'Running' : data.robot.connection === 'ONLINE' ? 'Idle' : 'Offline'} note={data.robot.connection === 'ONLINE' ? 'ESP32 heartbeat received' : 'ESP32 is not connected'} icon={Cpu} color="amber" />
    </div>
    <div className="dashboard-grid">
      <section className="panel category-panel"><div className="panel-heading"><div><h2>Package distribution</h2><p>Registered packages by destination category</p></div><button className="text-button" onClick={() => setActive('packages')}>View packages <ArrowUpRight size={14} /></button></div><div className="category-total"><strong>{packageCount}</strong><span>total packages</span></div><div className="category-bars">{categoryCounts.map(({ category, count }) => <div className="bar-row" key={category}><div className="bar-label"><CategoryBadge category={category} /><strong>{count}</strong></div><div className="bar-track"><div className={`bar-fill ${category.toLowerCase()}`} style={{ width: `${(count / max) * 100}%` }} /></div></div>)}</div><div className="category-foot"><span><i className="dot office" />OFFICE</span><span><i className="dot books" />BOOKS</span><span><i className="dot toys" />TOYS</span></div></section>
      <section className="panel robot-panel"><div className="panel-heading"><div><h2>Robot connection</h2><p>Controller and network bridge</p></div><span className={`live-indicator ${data.robot.connection === 'ONLINE' ? 'connected' : ''}`}><i /> {data.robot.connection}</span></div><div className="robot-visual"><div className="robot-orbit orbit-one" /><div className="robot-orbit orbit-two" /><div className="robot-core"><Cpu size={32} /></div><span className="orbit-node node-a"><Wifi size={14} /></span><span className="orbit-node node-b"><Radio size={14} /></span></div><div className="robot-details"><div><span>Controller</span><strong>STM32F411CEU6</strong></div><div><span>Network bridge</span><strong>ESP32 · {data.robot.connection}</strong></div></div><button className="outline-button full-width" onClick={() => setActive('robot')}>Open robot control <ArrowRight size={15} /></button></section>
    </div>
    <section className="panel table-panel"><div className="panel-heading"><div><h2>Recent processes</h2><p>Latest sorting activity from your warehouse</p></div><button className="text-button" onClick={() => setActive('processes')}>All processes <ArrowUpRight size={14} /></button></div>{latestProcesses.length ? <div className="table-wrap"><table><thead><tr><th>PROCESS ID</th><th>STARTED BY</th><th>PACKAGES</th><th>DURATION</th><th>STATUS</th><th /></tr></thead><tbody>{latestProcesses.map((p) => <tr key={p.id}><td><strong className="mono">{p.id}</strong><small>{formatDate(p.startedAt)}</small></td><td>{p.user}</td><td>{p.packages} packages</td><td>{p.duration}</td><td><StatusBadge status={p.status} /></td><td><button className="row-action" onClick={() => setActive('processes')}><ArrowUpRight size={15} /></button></td></tr>)}</tbody></table></div> : <EmptyState title="No process history yet" description="Completed sorting cycles will appear here." />}</section>
  </>;
}

function formatDate(value) { return new Date(value).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); }

function ProductsPage({ data, setData }) {
  const [query, setQuery] = useState(''); const [category, setCategory] = useState('ALL'); const [modal, setModal] = useState(null); const [draft, setDraft] = useState({ name: '', sku: '', category: 'OFFICE', description: '', stock: 0 }); const [error, setError] = useState('');
  const filtered = data.products.filter((p) => (category === 'ALL' || p.category === category) && `${p.name} ${p.sku} ${p.description}`.toLowerCase().includes(query.toLowerCase()));
  const openNew = () => { setDraft({ name: '', sku: '', category: 'OFFICE', description: '', stock: 0 }); setError(''); setModal({ mode: 'new' }); };
  const openEdit = (p) => { setDraft({ ...p }); setError(''); setModal({ mode: 'edit', id: p.id }); };
  const save = (e) => { e.preventDefault(); const sku = draft.sku.trim().toUpperCase(); if (!draft.name.trim() || !sku) return setError('Product name and SKU are required.'); if (data.products.some((p) => p.sku.toLowerCase() === sku.toLowerCase() && p.id !== modal.id)) return setError('That SKU is already in use.'); if (modal.mode === 'edit' && data.products.find((p) => p.id === modal.id)?.category !== draft.category && data.packages.some((pkg) => pkg.productIds.includes(modal.id))) return setError('This product is linked to a package. Remove it from the package before changing its category.');
    if (modal.mode === 'new') setData((d) => ({ ...d, products: [{ ...draft, id: makeId('PRD'), sku, stock: Number(draft.stock) || 0 }, ...d.products] }));
    else setData((d) => ({ ...d, products: d.products.map((p) => p.id === modal.id ? { ...draft, sku, stock: Number(draft.stock) || 0 } : p) })); setModal(null);
  };
  const remove = (p) => { const inPackage = data.packages.some((pkg) => pkg.productIds.includes(p.id)); if (inPackage) return window.alert('This product belongs to a registered package. Remove it from the package before deleting the product.'); if (window.confirm(`Delete ${p.name}?`)) setData((d) => ({ ...d, products: d.products.filter((x) => x.id !== p.id) })); };
  return <>
    <PageHeading eyebrow="INVENTORY / CATALOG" title="Products" description="Manage the products that make up your registered packages." action={<PrimaryButton onClick={openNew}>Add product</PrimaryButton>} />
    <div className="stats-grid compact-stats"><StatCard label="Total products" value={data.products.length} note="In product catalog" icon={Tag} color="blue" />{CATEGORIES.map((cat) => <StatCard key={cat} label={cat} value={data.products.filter((p) => p.category === cat).length} note="Products assigned" icon={cat === 'OFFICE' ? BriefcaseIcon : cat === 'BOOKS' ? BookIcon : ToyIcon} color={cat.toLowerCase()} />)}</div>
    <section className="panel table-panel"><div className="toolbar"><SearchBox value={query} onChange={setQuery} placeholder="Search by product name or SKU..." /><div className="toolbar-right"><div className="filter-select"><ListFilter size={15} /><select value={category} onChange={(e) => setCategory(e.target.value)}><option value="ALL">All categories</option>{CATEGORIES.map((c) => <option key={c}>{c}</option>)}</select><ChevronDown size={13} /></div><span className="result-count">{filtered.length} results</span></div></div>
      {filtered.length ? <div className="table-wrap"><table><thead><tr><th>PRODUCT</th><th>SKU</th><th>CATEGORY</th><th>STOCK</th><th>DESCRIPTION</th><th /></tr></thead><tbody>{filtered.map((p) => <tr key={p.id}><td><div className="product-cell"><div className={`product-icon ${p.category.toLowerCase()}`}>{p.category === 'OFFICE' ? <BriefcaseIcon /> : p.category === 'BOOKS' ? <BookIcon /> : <ToyIcon />}</div><div><strong>{p.name}</strong><small>{p.id}</small></div></div></td><td className="mono">{p.sku}</td><td><CategoryBadge category={p.category} /></td><td><strong>{p.stock}</strong> <span className="muted">units</span></td><td className="description-cell">{p.description || '—'}</td><td><RowMenu onEdit={() => openEdit(p)} onDelete={() => remove(p)} /></td></tr>)}</tbody></table></div> : <EmptyState title="No products found" description="Try another search or add a new product." action={<PrimaryButton onClick={openNew}>Add product</PrimaryButton>} />}</section>
    {modal && <Modal title={modal.mode === 'new' ? 'Add product' : 'Edit product'} subtitle="Every product belongs to exactly one sorting category." onClose={() => setModal(null)} footer={<><button className="button secondary" onClick={() => setModal(null)}>Cancel</button><button className="button primary" type="submit" form="product-form">Save product</button></>}><form id="product-form" className="form-grid" onSubmit={save}><Field label="Product name"><input autoFocus value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="e.g. A5 notebook set" /></Field><Field label="SKU"><input value={draft.sku} onChange={(e) => setDraft({ ...draft, sku: e.target.value })} placeholder="e.g. OFF-1003" /></Field><Field label="Category"><select value={draft.category} onChange={(e) => setDraft({ ...draft, category: e.target.value })}>{CATEGORIES.map((c) => <option key={c}>{c}</option>)}</select></Field><Field label="Available stock"><input type="number" min="0" value={draft.stock} onChange={(e) => setDraft({ ...draft, stock: e.target.value })} /></Field><Field label="Description" className="span-2"><textarea rows="3" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} placeholder="Short product description" /></Field>{error && <div className="form-error span-2"><AlertCircle size={15} />{error}</div>}</form></Modal>}
  </>;
}

function BriefcaseIcon() { return <span className="icon-glyph">▤</span>; }
function BookIcon() { return <span className="icon-glyph">▥</span>; }
function ToyIcon() { return <span className="icon-glyph">◇</span>; }
function RowMenu({ onEdit, onDelete }) { const [open, setOpen] = useState(false); return <div className="row-menu-wrap"><button className="row-action" onClick={() => setOpen(!open)} aria-label="Row actions"><MoreHorizontal size={17} /></button>{open && <><div className="menu-dismiss" onClick={() => setOpen(false)} /><div className="row-menu"><button onClick={() => { setOpen(false); onEdit(); }}>Edit</button><button className="danger-text" onClick={() => { setOpen(false); onDelete(); }}>Delete</button></div></>}</div>; }

function PackagesPage({ data, setData, prefillRfid, onPrefillUsed }) {
  const [query, setQuery] = useState(''); const [category, setCategory] = useState('ALL'); const [modal, setModal] = useState(null); const [draft, setDraft] = useState({ rfid: '', productIds: [] }); const [error, setError] = useState('');
  // Opened from Developer mode with a freshly read RFID tag: start a new package with it.
  useEffect(() => {
    if (!prefillRfid) return;
    setDraft({ rfid: prefillRfid, productIds: [] }); setError(''); setModal({ mode: 'new' });
    onPrefillUsed();
  }, [prefillRfid]);
  const filtered = data.packages.filter((p) => (category === 'ALL' || p.category === category) && `${p.id} ${p.rfid} ${p.category}`.toLowerCase().includes(query.toLowerCase()));
  const productCategory = draft.productIds.length ? data.products.find((p) => p.id === draft.productIds[0])?.category : null;
  const selectableProducts = data.products.filter((p) => !productCategory || p.category === productCategory || draft.productIds.includes(p.id));
  const openNew = () => { setDraft({ rfid: '', productIds: [] }); setError(''); setModal({ mode: 'new' }); };
  const openEdit = (p) => { setDraft({ rfid: p.rfid, productIds: [...p.productIds] }); setError(''); setModal({ mode: 'edit', id: p.id }); };
  const toggleProduct = (id) => setDraft((d) => ({ ...d, productIds: d.productIds.includes(id) ? d.productIds.filter((x) => x !== id) : [...d.productIds, id] }));
  const save = (e) => { e.preventDefault(); const rfid = draft.rfid.replace(/\s/g, '').toUpperCase(); if (!/^(?:[A-F0-9]{8}|[A-F0-9]{14}|[A-F0-9]{20})$/.test(rfid)) return setError('Enter a 4-, 7-, or 10-byte hexadecimal RFID UID (8, 14, or 20 characters).'); if (!draft.productIds.length) return setError('Select at least one product.'); if (new Set(draft.productIds.map((id) => data.products.find((p) => p.id === id)?.category)).size !== 1) return setError('All products in a package must belong to the same category.'); if (data.packages.some((p) => p.rfid.toLowerCase() === rfid.toLowerCase() && p.id !== modal.id)) return setError('This RFID UID is already assigned to another package.');
    const categoryName = data.products.find((p) => p.id === draft.productIds[0]).category; const pkg = { ...draft, rfid, category: categoryName, productIds: draft.productIds, status: 'REGISTERED' };
    if (modal.mode === 'new') setData((d) => ({ ...d, packages: [{ ...pkg, id: makeId('PKG'), createdAt: new Date().toISOString() }, ...d.packages] })); else setData((d) => ({ ...d, packages: d.packages.map((p) => p.id === modal.id ? { ...p, ...pkg } : p) })); setModal(null);
  };
  const remove = (p) => { if (window.confirm(`Delete package ${p.id}?`)) setData((d) => ({ ...d, packages: d.packages.filter((x) => x.id !== p.id) })); };
  return <>
    <PageHeading eyebrow="INVENTORY / RFID" title="Packages" description="Register physical packages, assign unique RFID identifiers, and define their contents." action={<PrimaryButton onClick={openNew} icon={PackagePlus}>Register package</PrimaryButton>} />
    <div className="info-banner"><ShieldCheck size={18} /><div><strong>Category consistency is enforced</strong><span>Every product in a package must share the same category. The package destination is derived automatically from its contents.</span></div></div>
    <section className="panel table-panel"><div className="toolbar"><SearchBox value={query} onChange={setQuery} placeholder="Search package ID or RFID UID..." /><div className="toolbar-right"><div className="filter-select"><ListFilter size={15} /><select value={category} onChange={(e) => setCategory(e.target.value)}><option value="ALL">All categories</option>{CATEGORIES.map((c) => <option key={c}>{c}</option>)}</select><ChevronDown size={13} /></div><span className="result-count">{filtered.length} packages</span></div></div>
      {filtered.length ? <div className="table-wrap"><table><thead><tr><th>PACKAGE</th><th>RFID UID</th><th>CONTENTS</th><th>CATEGORY / DESTINATION</th><th>REGISTERED</th><th>STATUS</th><th /></tr></thead><tbody>{filtered.map((p) => <tr key={p.id}><td><div className="product-cell"><div className="product-icon package-icon"><Package size={17} /></div><div><strong>{p.id}</strong><small>Physical package</small></div></div></td><td><span className="uid-chip">{p.rfid}</span></td><td><strong>{p.productIds.length}</strong> <span className="muted">products</span><small className="table-subline">{p.productIds.map((id) => data.products.find((x) => x.id === id)?.name || 'Removed product').join(', ')}</small></td><td><CategoryBadge category={p.category} /></td><td>{formatDate(p.createdAt)}</td><td><StatusBadge status={p.status} /></td><td><RowMenu onEdit={() => openEdit(p)} onDelete={() => remove(p)} /></td></tr>)}</tbody></table></div> : <EmptyState title="No packages found" description="Register a package and link its RFID UID to the products inside." action={<PrimaryButton onClick={openNew} icon={PackagePlus}>Register package</PrimaryButton>} />}</section>
    {modal && <Modal title={modal.mode === 'new' ? 'Register package' : 'Edit package'} subtitle="Assign a unique RFID tag and select products with a matching category." onClose={() => setModal(null)} footer={<><button className="button secondary" onClick={() => setModal(null)}>Cancel</button><button className="button primary" type="submit" form="package-form">Save package</button></>}><form id="package-form" onSubmit={save} className="form-grid"><Field label="RFID UID" hint="Hexadecimal UID read by the RC522 module." className="span-2"><input autoFocus value={draft.rfid} onChange={(e) => setDraft({ ...draft, rfid: e.target.value.toUpperCase() })} placeholder="e.g. A1B2C3D4" maxLength={20} /></Field><div className="span-2 selection-head"><div><strong>Package contents</strong><span>Select one or more products. Mixed categories are not allowed.</span></div><span className="selection-count">{draft.productIds.length} selected</span></div><div className="product-picker span-2">{data.products.length ? selectableProducts.map((p) => <label key={p.id} className={`picker-item ${draft.productIds.includes(p.id) ? 'selected' : ''}`}><input type="checkbox" checked={draft.productIds.includes(p.id)} onChange={() => toggleProduct(p.id)} /><span className="picker-check">{draft.productIds.includes(p.id) && <Check size={13} />}</span><span className="picker-main"><strong>{p.name}</strong><small>{p.sku}</small></span><CategoryBadge category={p.category} /></label>) : <div className="picker-empty">Create products before registering a package.</div>}</div>{productCategory && <div className="derived-category span-2"><span>Derived destination</span><CategoryBadge category={productCategory} /><small>Determined by the selected products</small></div>}{error && <div className="form-error span-2"><AlertCircle size={15} />{error}</div>}</form></Modal>}
  </>;
}

function ProcessesPage({ data }) {
  const [query, setQuery] = useState(''); const [status, setStatus] = useState('ALL'); const [selected, setSelected] = useState(null);
  const filtered = data.processes.filter((p) => (status === 'ALL' || p.status === status) && `${p.id} ${p.user} ${p.categories.join(' ')}`.toLowerCase().includes(query.toLowerCase()));
  const totalPackages = data.processes.reduce((a, p) => a + p.packages, 0);
  return <>
    <PageHeading eyebrow="OPERATIONS / HISTORY" title="Processes" description="Review sorting runs, processed packages, categories, and completion times." action={<button className="button secondary" onClick={() => downloadCSV(data.processes)}><Download size={16} />Export CSV</button>} />
    <div className="stats-grid compact-stats"><StatCard label="Total runs" value={data.processes.length} note="Recorded process sessions" icon={Activity} color="blue" /><StatCard label="Packages processed" value={totalPackages} note="Across all runs" icon={PackageCheck} color="green" /><StatCard label="Completed runs" value={data.processes.filter((p) => p.status === 'COMPLETED').length} note="Successfully completed" icon={CheckCircle2} color="violet" /><StatCard label="Average duration" value={averageDuration(data.processes)} note="Completed runs" icon={Clock3} color="amber" /></div>
    <section className="panel table-panel"><div className="toolbar"><SearchBox value={query} onChange={setQuery} placeholder="Search process ID or user..." /><div className="toolbar-right"><div className="filter-select"><ListFilter size={15} /><select value={status} onChange={(e) => setStatus(e.target.value)}><option value="ALL">All statuses</option><option value="COMPLETED">Completed</option><option value="FAILED">Failed</option><option value="CANCELLED">Cancelled</option><option value="RUNNING">Running</option></select><ChevronDown size={13} /></div><span className="result-count">{filtered.length} processes</span></div></div>
      {filtered.length ? <div className="table-wrap"><table><thead><tr><th>PROCESS</th><th>STARTED BY</th><th>PACKAGES</th><th>CATEGORIES</th><th>DURATION</th><th>STATUS</th><th /></tr></thead><tbody>{filtered.map((p) => <tr key={p.id}><td><strong className="mono">{p.id}</strong><small>{formatDate(p.startedAt)}</small></td><td>{p.user}</td><td><strong>{p.packages}</strong> packages</td><td><div className="category-stack">{p.categories.map((c) => <CategoryBadge key={c} category={c} />)}</div></td><td>{p.duration}</td><td><StatusBadge status={p.status} /></td><td><button className="row-action" title="View details" onClick={() => setSelected(p)}><ArrowUpRight size={15} /></button></td></tr>)}</tbody></table></div> : <EmptyState title="No processes found" description="Completed robot runs will be recorded here." />}</section>
    {selected && <Modal title="Process details" subtitle={selected.id} onClose={() => setSelected(null)} footer={<button className="button secondary" onClick={() => setSelected(null)}>Close</button>}><div className="detail-grid"><div><span>Started</span><strong>{formatDate(selected.startedAt)}</strong></div><div><span>Started by</span><strong>{selected.user}</strong></div><div><span>Packages sorted</span><strong>{selected.packages}</strong></div><div><span>Duration</span><strong>{selected.duration}</strong></div></div><h3 className="subsection-title">Processed packages</h3><div className="detail-list">{(selected.details || []).map((item, i) => <div key={`${item.rfid}-${i}`}><span className="uid-chip">{item.rfid}</span>{item.category ? <CategoryBadge category={item.category} /> : <span className="category-badge unclassified">UNCLASSIFIED</span>}<StatusBadge status={item.status || 'SORTED'} /></div>)}</div></Modal>}
  </>;
}
function averageDuration(items) { const vals = items.filter((p) => p.status === 'COMPLETED').map((p) => { const [m, s] = p.duration.split(':').map(Number); return m * 60 + s; }); if (!vals.length) return '—'; const avg = Math.round(vals.reduce((a, b) => a + b, 0) / vals.length); return `${Math.floor(avg / 60)}:${String(avg % 60).padStart(2, '0')}`; }
function downloadCSV(processes) { const rows = [['Process ID', 'Started at', 'User', 'Packages', 'Categories', 'Duration', 'Status'], ...processes.map((p) => [p.id, p.startedAt, p.user, p.packages, p.categories.join('|'), p.duration, p.status])]; const csv = rows.map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n'); const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })); const a = document.createElement('a'); a.href = url; a.download = 'packbot-processes.csv'; a.click(); URL.revokeObjectURL(url); }

function RobotPage({ data, setData, onRefresh }) {
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  const online = data.robot.connection === 'ONLINE';
  const queued = Boolean(data.robot.processQueued);
  const stopQueued = data.robot.lastState === 'STOP_QUEUED';
  const running = data.robot.status === 'RUNNING' || Boolean(data.robot.processRunning) || queued;

  const refreshLive = async () => {
    const [robot, events] = await Promise.all([
      api.get('/robot/status'), api.get('/robot/events?limit=80'),
    ]);
    setData((current) => ({
      ...current,
      robot: {
        status: robot.status,
        processRunning: Boolean(robot.processRunning),
        processQueued: Boolean(robot.processQueued),
        activeProcessId: robot.activeProcessId || null,
        connection: robot.online ? 'ONLINE' : 'OFFLINE',
        lastSeen: robot.lastSeen ? new Date(robot.lastSeen).toLocaleTimeString() : '—',
        lastState: robot.lastState,
        batteryVoltage: robot.batteryVoltage,
      },
      events,
    }));
  };

  useEffect(() => {
    let active = true;
    const tick = async () => {
      try {
        const [robot, events] = await Promise.all([
          api.get('/robot/status'), api.get('/robot/events?limit=80'),
        ]);
        if (!active) return;
        setData((current) => ({
          ...current,
          robot: {
            status: robot.status,
            processRunning: Boolean(robot.processRunning),
            processQueued: Boolean(robot.processQueued),
            activeProcessId: robot.activeProcessId || null,
            connection: robot.online ? 'ONLINE' : 'OFFLINE',
            lastSeen: robot.lastSeen ? new Date(robot.lastSeen).toLocaleTimeString() : '—',
            lastState: robot.lastState,
            batteryVoltage: robot.batteryVoltage,
          },
          events,
        }));
      } catch (error) {
        if (active) setNotice(error.message);
      }
    };
    tick();
    const timer = setInterval(tick, 2000);
    return () => { active = false; clearInterval(timer); };
  }, []);

  const start = async () => {
    setPending(true); setNotice('');
    try {
      const result = await api.post('/robot/start', { robotId: 'packbot-01' });
      setNotice(`START command queued (${result.commandId}). The ESP32 will forward it to the STM32.`);
      await onRefresh();
    } catch (error) { setNotice(error.message); }
    finally { setPending(false); }
  };

  const stop = async () => {
    setPending(true); setNotice('');
    try {
      const result = await api.post('/robot/stop', stopQueued ? { force: true } : {});
      if (result.status === 'CANCELLED_BEFORE_START') {
        setNotice('START was cancelled before the ESP32 delivered it to the STM32.');
      } else if (result.status === 'FORCE_STOPPED') {
        setNotice('Process force-stopped. You can start a new cycle now.');
      } else {
        setNotice(`STOP command queued (${result.commandId}). Click "Force stop" if the robot does not respond.`);
      }
      await onRefresh();
    } catch (error) { setNotice(error.message); }
    finally { setPending(false); }
  };

  const clearEvents = async () => {
    try { await api.delete('/robot/events'); await refreshLive(); }
    catch (error) { setNotice(error.message); }
  };

  return <>
    <PageHeading eyebrow="OPERATIONS / ROBOT" title="Robot control" description="Monitor the PackBot controller, queue a sorting cycle, and inspect live communication events." action={<span className={`demo-tag ${online ? 'connected' : ''}`}><i />{online ? 'ESP32 CONNECTED' : 'ROBOT OFFLINE'}</span>} />
    <div className={`robot-alert ${online ? 'robot-alert-online' : ''}`}><div className="alert-icon">{online ? <CheckCircle2 size={18} /> : <AlertCircle size={18} />}</div><div><strong>{online ? 'ESP32 bridge is communicating with the API' : 'Robot is offline — start is disabled'}</strong><span>{online ? `Last telemetry: ${data.robot.lastSeen}. Commands will be delivered to the ESP32 over Wi-Fi and then forwarded to the STM32 over USART2.` : 'Power the ESP32, connect it to Wi-Fi, configure the API URL and robot key, and wait for its first STM32 status message.'}</span></div></div>
    <div className="robot-layout"><div className="robot-main-column"><section className="panel robot-control-card"><div className="panel-heading"><div><h2>PackBot status</h2><p>Live operating state · Express API</p></div><StatusBadge status={data.robot.status} /></div><div className={`robot-stage ${running ? 'working' : ''}`}><div className="stage-grid" /><div className="stage-ring ring-1" /><div className="stage-ring ring-2" /><div className="stage-bot"><div className="bot-top"><div className="bot-eye" /><div className="bot-eye" /></div><div className="bot-base"><span /><span /><span /></div><div className="bot-wheel left" /><div className="bot-wheel right" /></div><div className="stage-label label-top"><span>STM32F411CEU6</span><i /></div><div className="stage-label label-bottom"><i /><span>ESP32 · Wi-Fi bridge</span></div></div><div className="robot-state-copy"><strong>{queued ? 'Start command queued — waiting for controller' : running ? 'Sorting cycle in progress' : online ? 'Robot is standing by' : 'Waiting for robot connection'}</strong><span>{data.robot.lastState || 'No controller telemetry received yet.'}</span></div><div className="robot-controls"><button className="button primary start-button" onClick={start} disabled={!online || running || pending}><Play size={16} fill="currentColor" />{pending ? 'Sending command…' : 'Start automatic process'}</button><button className="button danger-outline" onClick={stop} disabled={!running || pending}><Square size={14} fill="currentColor" />{stopQueued ? 'Force stop' : 'Stop'}</button><button className="button secondary" onClick={refreshLive} disabled={pending}><Activity size={15} />Refresh telemetry</button></div>{notice && <div className="robot-notice"><CheckCircle2 size={15} />{notice}</div>}</section>
      <section className="panel sequence-panel"><div className="panel-heading"><div><h2>Operating sequence</h2><p>Expected robot workflow from the design document</p></div><span className="sequence-caption">8 STAGES</span></div><div className="sequence-list">{[['01','Lower barrier & approach shelf','The robot follows the floor line toward the shelf.'],['02','Detect shelf distance','HC-SR04 stops the robot at the pickup reference.'],['03','Pick up package','Barrier raises, robot reverses, tray sensor checks presence.'],['04','Read RFID tag','RC522 reads the package identifier.'],['05','Classify package','ESP32 requests OFFICE, BOOKS, or TOYS from the server.'],['06','Navigate to destination','STM32 selects the category-specific route.'],['07','Unload package','Tray servos lower together to release the package.'],['08','Return to pickup','Robot follows the line back to the next pickup position.']].map(([num, title, desc]) => <div className="sequence-step" key={num}><div className={`step-number ${running && ((num === '01' && data.robot.lastState === 'APPROACHING_SHELF') || (num === '05' && data.robot.lastState === 'WAITING_CLASSIFICATION')) ? 'step-active' : ''}`}>{num}</div><div><strong>{title}</strong><span>{desc}</span></div></div>)}</div></section></div>
      <div className="robot-side-column"><section className="panel connection-panel"><div className="panel-heading"><div><h2>Connectivity</h2><p>Network and controller links</p></div><span className={`connection-status ${online ? 'connected' : ''}`}><i />{online ? 'Online' : 'Offline'}</span></div><div className="connection-row"><div className="connection-icon stm"><Cpu size={17} /></div><div><strong>STM32F411CEU6</strong><span>Main controller · USART2</span></div><StatusBadge status={online ? data.robot.lastState || 'ONLINE' : 'OFFLINE'} /></div><div className="connection-line"><i /></div><div className="connection-row"><div className="connection-icon esp"><Wifi size={17} /></div><div><strong>ESP32</strong><span>Wi-Fi bridge · REST API</span></div><StatusBadge status={online ? 'ONLINE' : 'OFFLINE'} /></div><div className="connection-meta"><div><span>UART baud rate</span><strong>115200 · 8-N-1</strong></div><div><span>Last activity</span><strong>{data.robot.lastSeen || '—'}</strong></div><div><span>Battery</span><strong>{data.robot.batteryVoltage == null ? '—' : `${data.robot.batteryVoltage.toFixed(2)} V`}</strong></div></div></section>
      <section className="panel event-panel"><div className="panel-heading"><div><h2>Communication log</h2><p>Latest events received from the ESP32</p></div><span className="event-count">{data.events.length} events</span></div><div className="event-list">{data.events.slice(0, 12).map((event) => <div className="event-item" key={event.id}><div className={`event-dot ${event.tone}`} /><div className="event-content"><div><strong>{event.type} · {event.state}</strong><time>{event.time}</time></div><p>{event.message}</p></div></div>)}</div><button className="text-button event-clear" onClick={clearEvents}>Clear event log <Trash2 size={13} /></button></section></div></div>
  </>;
}

function UsersPage({ data, setData }) {
  const [query, setQuery] = useState(''); const [modal, setModal] = useState(null); const [draft, setDraft] = useState({ name: '', email: '', role: 'Operator', password: '' }); const [error, setError] = useState('');
  const filtered = data.users.filter((u) => `${u.name} ${u.email} ${u.role}`.toLowerCase().includes(query.toLowerCase()));
  const openNew = () => { setDraft({ name: '', email: '', role: 'Operator', password: '' }); setError(''); setModal({ mode: 'new' }); };
  const openEdit = (u) => { setDraft({ name: u.name, email: u.email, role: u.role, password: '' }); setError(''); setModal({ mode: 'edit', id: u.id }); };
  const save = (e) => { e.preventDefault(); if (!draft.name.trim() || !/^\S+@\S+\.\S+$/.test(draft.email)) return setError('Enter a name and a valid email address.'); if (modal.mode === 'new' && draft.password.length < 10) return setError('Initial password must contain at least 10 characters.'); if (data.users.some((u) => u.email.toLowerCase() === draft.email.toLowerCase() && u.id !== modal.id)) return setError('This email address is already registered.'); if (modal.mode === 'new') setData((d) => ({ ...d, users: [{ ...draft, id: makeId('USR'), status: 'ACTIVE' }, ...d.users] })); else setData((d) => ({ ...d, users: d.users.map((u) => u.id === modal.id ? { ...u, ...draft } : u) })); setModal(null); };
  const remove = (u) => { if (window.confirm(`Delete user ${u.name}?`)) setData((d) => ({ ...d, users: d.users.filter((x) => x.id !== u.id) })); };
  return <>
    <PageHeading eyebrow="ADMINISTRATION / ACCESS" title="Users" description="Manage who can access PackBot and control their application permissions." action={<PrimaryButton onClick={openNew} icon={UserRound}>Add user</PrimaryButton>} />
    <div className="info-banner"><ShieldCheck size={18} /><div><strong>Role-based access</strong><span>Administrators have full access, including robot control and user management. Operators can manage inventory and view process history.</span></div></div>
    <section className="panel table-panel"><div className="toolbar"><SearchBox value={query} onChange={setQuery} placeholder="Search by name or email..." /><div className="toolbar-right"><span className="result-count">{filtered.length} users</span></div></div>{filtered.length ? <div className="table-wrap"><table><thead><tr><th>USER</th><th>EMAIL ADDRESS</th><th>ROLE</th><th>STATUS</th><th>DATE ADDED</th><th /></tr></thead><tbody>{filtered.map((u, i) => <tr key={u.id}><td><div className="product-cell"><div className={`user-avatar avatar-${i % 4}`}>{u.name.split(' ').map((x) => x[0]).slice(0, 2).join('')}</div><div><strong>{u.name}</strong><small>{u.id}</small></div></div></td><td>{u.email}</td><td><span className={`role-pill ${u.role === 'Administrator' ? 'admin' : ''}`}>{u.role === 'Administrator' ? <ShieldCheck size={13} /> : <UserRound size={13} />}{u.role}</span></td><td><StatusBadge status={u.status} /></td><td>{u.createdAt ? formatDate(u.createdAt) : '—'}</td><td><RowMenu onEdit={() => openEdit(u)} onDelete={() => remove(u)} /></td></tr>)}</tbody></table></div> : <EmptyState title="No users found" description="Try a different search or add a new user." action={<PrimaryButton onClick={openNew} icon={UserRound}>Add user</PrimaryButton>} />}</section>
    {modal && <Modal title={modal.mode === 'new' ? 'Add user' : 'Edit user'} subtitle="Choose the access role for this account." onClose={() => setModal(null)} footer={<><button className="button secondary" onClick={() => setModal(null)}>Cancel</button><button className="button primary" type="submit" form="user-form">Save user</button></>}><form id="user-form" className="form-grid" onSubmit={save}><Field label="Full name" className="span-2"><input autoFocus value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="e.g. Morgan Smith" /></Field><Field label="Email address" className="span-2"><input type="email" value={draft.email} onChange={(e) => setDraft({ ...draft, email: e.target.value })} placeholder="name@company.com" /></Field>{modal.mode === 'new' && <Field label="Initial password" className="span-2"><input type="password" minLength={10} value={draft.password} onChange={(e) => setDraft({ ...draft, password: e.target.value })} placeholder="At least 10 characters" /></Field>}<Field label="Application role" className="span-2"><select value={draft.role} onChange={(e) => setDraft({ ...draft, role: e.target.value })}><option>Operator</option><option>Administrator</option></select></Field><div className="permission-preview span-2"><strong>{draft.role} permissions</strong><span>{draft.role === 'Administrator' ? 'Users · Products · Packages · Processes · Robot control' : 'Products · Packages · Processes'}</span></div>{error && <div className="form-error span-2"><AlertCircle size={15} />{error}</div>}</form></Modal>}
  </>;
}

function LoginPage({ onLogin }) {
  const [email, setEmail] = useState('admin@packbot.local');
  const [password, setPassword] = useState('PackBotAdmin!2026');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (event) => {
    event.preventDefault(); setError(''); setBusy(true);
    try { await onLogin(email, password); }
    catch (err) { setError(err.message); }
    finally { setBusy(false); }
  };
  return <div className="login-shell">
    <div className="login-card">
      <div className="login-brand"><div className="brand-mark"><Boxes size={23} /></div><div><strong>PackBot</strong><span>WAREHOUSE SYSTEM</span></div></div>
      <div className="login-heading"><span className="eyebrow">OPERATIONS PLATFORM</span><h1>Welcome back</h1><p>Sign in to manage inventory and monitor your sorting robot.</p></div>
      <form onSubmit={submit} className="login-form">
        <label className="field"><span className="field-label">Email address</span><input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required /></label>
        <label className="field"><span className="field-label">Password</span><input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
        {error && <div className="form-error"><AlertCircle size={15} />{error}</div>}
        <button className="button primary login-submit" type="submit" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'} <ArrowRight size={16} /></button>
      </form>
      <div className="login-hint"><ShieldCheck size={15} /><div><strong>First-run credentials</strong><span>Administrator and Operator demo accounts are listed in the setup README. Change these passwords before production use.</span></div></div>
      <div className="login-footer">© 2026 PackBot · Warehouse automation</div>
    </div>
    <div className="login-side"><div className="login-side-content"><div className="login-side-mark"><Cpu size={27} /></div><span>SMART SORTING WORKFLOW</span><h2>From RFID scan to the right destination.</h2><p>Manage packages, follow every process, and coordinate the STM32 controller through the ESP32 network bridge.</p><div className="login-side-stats"><div><strong>3</strong><span>Categories</span></div><div><strong>2</strong><span>Controllers</span></div><div><strong>1</strong><span>Sorting flow</span></div></div></div></div>
  </div>;
}

function AuthenticatedApp({ user, onLogout }) {
  const role = user.role;
  const { data, setData, loading, syncError, refresh } = usePackbotData(role === 'Administrator');
  const [active, setActive] = useState('dashboard');
  const [mobileOpen, setMobileOpen] = useState(false);
  const [prefillRfid, setPrefillRfid] = useState('');
  const registerUid = (uid) => { setPrefillRfid(uid); setActive('packages'); };
  const visibleItems = navItems.filter((item) => !item.admin || role === 'Administrator');
  useEffect(() => {
    if (!visibleItems.some((item) => item.id === active)) setActive('dashboard');
  }, [role, active]);

  if (loading) return <div className="app-loading"><div className="brand-mark"><Boxes size={22} /></div><strong>Loading PackBot</strong><span>Connecting to PostgreSQL through the API…</span></div>;

  const activeItem = navItems.find((item) => item.id === active) || navItems[0];
  const renderPage = () => {
    if (active === 'products') return <ProductsPage data={data} setData={setData} />;
    if (active === 'packages') return <PackagesPage data={data} setData={setData} prefillRfid={prefillRfid} onPrefillUsed={() => setPrefillRfid('')} />;
    if (active === 'developer' && role === 'Administrator') return <DevModePage onRegisterUid={registerUid} />;
    if (active === 'processes') return <ProcessesPage data={data} />;
    if (active === 'robot' && role === 'Administrator') return <RobotPage data={data} setData={setData} onRefresh={refresh} />;
    if (active === 'users' && role === 'Administrator') return <UsersPage data={data} setData={setData} />;
    return <Dashboard data={data} setActive={setActive} role={role} user={user} />;
  };

  return <div className="app-shell">
    <Sidebar active={active} setActive={setActive} role={role} user={user} mobileOpen={mobileOpen} setMobileOpen={setMobileOpen} onLogout={onLogout} />
    <main className="main-area">
      <Topbar title={activeItem.label} onMenu={() => setMobileOpen(true)} user={user} />
      <div className="page-content">
        {syncError && <div className="api-error-banner"><AlertCircle size={16} /><span>{syncError}</span><button onClick={refresh}>Retry</button></div>}
        {renderPage()}
        <footer className="app-footer"><span>© 2026 PackBot · Warehouse automation</span><span><span className="footer-dot" /> Connected to PackBot API</span></footer>
      </div>
    </main>
  </div>;
}

export default function App() {
  const [session, setSession] = useState(null);
  const [authLoading, setAuthLoading] = useState(Boolean(getAuthToken()));
  useEffect(() => {
    if (!getAuthToken()) return;
    let active = true;
    api.get('/auth/me').then(({ user }) => { if (active) setSession(user); })
      .catch(() => { setAuthToken(null); })
      .finally(() => { if (active) setAuthLoading(false); });
    return () => { active = false; };
  }, []);

  const login = async (email, password) => {
    const result = await api.post('/auth/login', { email, password });
    setAuthToken(result.token);
    setSession(result.user);
  };
  const logout = () => { setAuthToken(null); setSession(null); };

  if (authLoading) return <div className="app-loading"><div className="brand-mark"><Boxes size={22} /></div><strong>Verifying session</strong><span>Contacting PackBot API…</span></div>;
  return session ? <AuthenticatedApp user={session} onLogout={logout} /> : <LoginPage onLogin={login} />;
}
