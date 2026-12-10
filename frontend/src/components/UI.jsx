import React from 'react';
import { X, Search, ChevronDown, Plus, ArrowUpRight, Package, BookOpen, BriefcaseBusiness, Blocks } from 'lucide-react';

export function Modal({ title, subtitle, onClose, children, footer }) {
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <section className="modal-card" role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head">
          <div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div>
          <button className="icon-button" onClick={onClose} aria-label="Close"><X size={18} /></button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </section>
    </div>
  );
}

export function Field({ label, hint, children, className = '' }) {
  return <label className={`field ${className}`}><span className="field-label">{label}</span>{children}{hint && <small>{hint}</small>}</label>;
}

export function StatusBadge({ status }) {
  const map = {
    ACTIVE: ['green', 'Active'], REGISTERED: ['blue', 'Registered'], COMPLETED: ['green', 'Completed'],
    RUNNING: ['blue', 'Running'], PENDING: ['amber', 'Pending'], FAILED: ['red', 'Failed'],
    STOPPED: ['gray', 'Stopped'], IDLE: ['gray', 'Idle'], ONLINE: ['green', 'Online'], OFFLINE: ['red', 'Offline'],
    CANCELLED: ['gray', 'Cancelled'], CLASSIFYING: ['amber', 'Classifying'], SORTED: ['green', 'Sorted'], REJECTED: ['red', 'Rejected'],
  };
  const [tone, label] = map[status] || ['gray', status || 'Unknown'];
  return <span className={`status-badge ${tone}`}><i />{label}</span>;
}

export function CategoryBadge({ category }) {
  const icon = category === 'OFFICE' ? <BriefcaseBusiness size={12} /> : category === 'BOOKS' ? <BookOpen size={12} /> : <Blocks size={12} />;
  return <span className={`category-badge ${String(category).toLowerCase()}`}>{icon}{category}</span>;
}

export function SearchBox({ value, onChange, placeholder = 'Search...' }) {
  return <div className="search-box"><Search size={16} /><input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} /></div>;
}

export function PageHeading({ eyebrow, title, description, action }) {
  return <div className="page-heading"><div><div className="eyebrow">{eyebrow}</div><h1>{title}</h1><p>{description}</p></div>{action}</div>;
}

export function StatCard({ label, value, note, icon: Icon, color = 'blue', trend }) {
  return <div className="stat-card"><div className={`stat-icon ${color}`}><Icon size={19} /></div><div className="stat-copy"><span>{label}</span><strong>{value}</strong><small>{note}</small></div>{trend && <span className="stat-trend"><ArrowUpRight size={13} />{trend}</span>}</div>;
}

export function EmptyState({ title, description, action }) {
  return <div className="empty-state"><div className="empty-icon"><Package size={22} /></div><strong>{title}</strong><p>{description}</p>{action}</div>;
}

export function PrimaryButton({ children, onClick, icon: Icon = Plus, type = 'button', disabled = false, variant = 'primary' }) {
  return <button type={type} className={`button ${variant}`} onClick={onClick} disabled={disabled}>{Icon && <Icon size={16} />}{children}</button>;
}

export function SelectChevron() { return <ChevronDown className="select-chevron" size={15} />; }
