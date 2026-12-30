import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, useNavigate, useParams } from 'react-router-dom';
import axios from 'axios';
import toast from 'react-hot-toast';
import { FiArrowLeft, FiEdit2, FiSearch } from 'react-icons/fi';
import { useAuth } from '../context/AuthContext';
import API_BASE_URL from '../config/api';
import { canAccessProcessingLog, seesWholeProcessingLog, CONTACT_TYPES, DEFAULT_STAGES } from '../utils/processingLog';
import './ProcessingLog.css';

const API = `${API_BASE_URL}/api/processing-log`;

const DETAILS = [
  ['name', 'Name'],
  ['phone_country_code', 'Phone code'],
  ['phone_number', 'Phone'],
  ['whatsapp_country_code', 'WhatsApp code'],
  ['whatsapp_number', 'WhatsApp'],
  ['email', 'Email'],
  ['age', 'Age'],
  ['occupation', 'Occupation'],
  ['qualification', 'Qualification'],
  ['year_of_experience', 'Experience (years)'],
  ['target_country', 'Target country'],
  ['residing_country', 'Residing country'],
  ['program', 'Program'],
  ['assessment_authority', 'Assessment authority'],
  ['occupation_mapped', 'Occupation mapped'],
];

const formatDateTime = (value) =>
  value
    ? new Date(value).toLocaleString('en-IN', {
        day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
      })
    : '';

const errorText = (error, fallback) => error.response?.data?.error || fallback;

const EntryForm = ({ initial, submitLabel, onSubmit, onCancel }) => {
  const [form, setForm] = useState(initial);
  const [saving, setSaving] = useState(false);
  const set = (key, value) => setForm((prev) => ({ ...prev, [key]: value }));
  const unchanged =
    form.stage.trim() === initial.stage && form.contact_type === initial.contact_type && form.note.trim() === initial.note;

  const submit = async (e) => {
    e.preventDefault();
    if (saving || unchanged) return;
    setSaving(true);
    const ok = await onSubmit(form);
    if (!ok) setSaving(false);
  };

  return (
    <form className="plog-form" onSubmit={submit}>
      <label className="plog-field">
        <span>Current stage of the file</span>
        <input
          list="plog-stages"
          value={form.stage}
          onChange={(e) => set('stage', e.target.value)}
          maxLength={100}
          placeholder="Pick or type a stage"
          required
        />
      </label>
      <fieldset className="plog-contact">
        <legend>What happened? (optional)</legend>
        {CONTACT_TYPES.map((type) => (
          <button
            key={type}
            type="button"
            className={`plog-chip ${form.contact_type === type ? 'active' : ''}`}
            aria-pressed={form.contact_type === type}
            onClick={() => set('contact_type', form.contact_type === type ? '' : type)}
          >
            {type}
          </button>
        ))}
      </fieldset>
      <label className="plog-field">
        <span>Notes</span>
        <textarea
          rows={3}
          value={form.note}
          onChange={(e) => set('note', e.target.value)}
          maxLength={5000}
          placeholder="For example: I talked to them, they will send the passport copy on Monday"
        />
      </label>
      <div className="plog-actions">
        <button type="submit" className="plog-btn primary" disabled={saving || unchanged}>
          {saving ? 'Saving...' : submitLabel}
        </button>
        {onCancel && (
          <button type="button" className="plog-btn" onClick={onCancel} disabled={saving}>Cancel</button>
        )}
      </div>
    </form>
  );
};

const ClientDetails = ({ client, onSaved }) => {
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);

  const save = async (e) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    try {
      await axios.put(`${API}/clients/${client.id}`, form);
      toast.success('Client details saved');
      setForm(null);
      onSaved();
    } catch (error) {
      toast.error(errorText(error, 'Could not save client details'));
    } finally {
      setSaving(false);
    }
  };

  const startEdit = () =>
    setForm(Object.fromEntries(DETAILS.map(([key]) => [key, client[key] == null ? '' : String(client[key])])));

  return (
    <section className="plog-card">
      <div className="plog-card-head">
        <h2>Client details</h2>
        {!form && (
          <button type="button" className="plog-btn" onClick={startEdit}><FiEdit2 /> Edit details</button>
        )}
      </div>
      {form ? (
        <form onSubmit={save}>
          <div className="plog-details">
            {DETAILS.map(([key, label]) => (
              <label key={key} className="plog-field">
                <span>{label}</span>
                <input
                  value={form[key]}
                  onChange={(e) => setForm((prev) => ({ ...prev, [key]: e.target.value }))}
                  required={key === 'name' || key === 'phone_number'}
                />
              </label>
            ))}
          </div>
          <div className="plog-actions">
            <button type="submit" className="plog-btn primary" disabled={saving}>{saving ? 'Saving...' : 'Save details'}</button>
            <button type="button" className="plog-btn" onClick={() => setForm(null)} disabled={saving}>Cancel</button>
          </div>
        </form>
      ) : (
        <dl className="plog-details">
          {DETAILS.filter(([key]) => !key.endsWith('_country_code')).map(([key, label]) => {
            const code = key === 'phone_number' ? client.phone_country_code : key === 'whatsapp_number' ? client.whatsapp_country_code : '';
            return (
              <div key={key}>
                <dt>{label}</dt>
                <dd>{client[key] ? `${code ? `${code} ` : ''}${client[key]}` : '-'}</dd>
              </div>
            );
          })}
        </dl>
      )}
    </section>
  );
};

const ClientLog = ({ clientId, onChanged, seesAll, team }) => {
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState('');
  const [editingId, setEditingId] = useState(null);
  const [assigning, setAssigning] = useState(false);
  const activeRef = useRef(true);

  const load = useCallback(async () => {
    try {
      const response = await axios.get(`${API}/clients/${clientId}`);
      if (activeRef.current) {
        setData(response.data);
        setFailed('');
      }
    } catch (error) {
      if (activeRef.current) setFailed(errorText(error, 'Could not load this client'));
    }
  }, [clientId]);

  useEffect(() => {
    activeRef.current = true;
    load();
    return () => { activeRef.current = false; };
  }, [load]);

  const save = async (request, message) => {
    try {
      await request();
      toast.success(message);
    } catch (error) {
      toast.error(errorText(error, 'Could not save the update'));
      return false;
    }
    await load();
    onChanged();
    return true;
  };

  const assign = async (staffId) => {
    const member = team.find((m) => String(m.id) === staffId);
    if (!member || assigning) return;
    if (!window.confirm(`Give ${data.client.name} to ${member.name}? The person handling this client now may no longer see it.`)) return;
    setAssigning(true);
    await save(() => axios.put(`${API}/clients/${clientId}/handler`, { staff_id: member.id }), `Client given to ${member.name}`);
    setAssigning(false);
  };

  if (failed) return <div className="plog-empty">{failed}</div>;
  if (!data) return <div className="plog-empty">Loading client...</div>;

  const { client, entries } = data;
  const currentStage = client.current_stage || '';

  return (
    <>
      <div className="plog-title">
        <h1>{client.name}</h1>
        {currentStage && <span className="plog-stage">{currentStage}</span>}
        {seesAll && (
          <label className="plog-handler">
            <span className="plog-muted">Handled by</span>
            <select value={client.processing_staff_id || ''} onChange={(e) => assign(e.target.value)} disabled={assigning}>
              {!client.processing_staff_id && <option value="">Nobody yet</option>}
              {client.processing_staff_id && !team.some((m) => m.id === client.processing_staff_id) && (
                <option value={client.processing_staff_id}>{client.handled_by || 'Former staff'}</option>
              )}
              {team.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
          </label>
        )}
      </div>

      <section className="plog-card">
        <h2>Add an update</h2>
        <EntryForm
          key={`${entries[0]?.id || 'first'}-${currentStage}`}
          initial={{ stage: currentStage, contact_type: '', note: '' }}
          submitLabel="Add update"
          onSubmit={(form) => save(() => axios.post(`${API}/clients/${clientId}/entries`, form), 'Update added')}
        />
      </section>

      <section className="plog-card">
        <h2>{seesAll ? 'Activity log' : 'My activity log'}</h2>
        {entries.length === 0 ? (
          <p className="plog-muted">No updates yet. Add the first one above.</p>
        ) : (
          <ol className="plog-entries">
            {entries.map((entry) => (
              <li key={entry.id}>
                {editingId === entry.id ? (
                  <EntryForm
                    initial={{ stage: entry.stage, contact_type: entry.contact_type || '', note: entry.note || '' }}
                    submitLabel="Save changes"
                    onCancel={() => setEditingId(null)}
                    onSubmit={async (form) => {
                      const ok = await save(() => axios.put(`${API}/entries/${entry.id}`, form), 'Update changed');
                      if (ok) setEditingId(null);
                      return ok;
                    }}
                  />
                ) : (
                  <>
                    <div className="plog-entry-head">
                      <span className="plog-stage">{entry.stage}</span>
                      {entry.contact_type && <span className="plog-tag">{entry.contact_type}</span>}
                      <button type="button" className="plog-link" onClick={() => setEditingId(entry.id)}><FiEdit2 /> Edit</button>
                    </div>
                    {entry.note && <p className="plog-note">{entry.note}</p>}
                    <p className="plog-muted">
                      {entry.created_by_name} · {formatDateTime(entry.created_at)}
                      {entry.updated_at && ` · edited by ${entry.updated_by_name}, ${formatDateTime(entry.updated_at)}`}
                    </p>
                  </>
                )}
              </li>
            ))}
          </ol>
        )}
      </section>

      <ClientDetails client={client} onSaved={() => { load(); onChanged(); }} />
    </>
  );
};

const ProcessingLogPage = ({ seesAll }) => {
  const { clientId } = useParams();
  const navigate = useNavigate();
  const [clients, setClients] = useState(null);
  const [failed, setFailed] = useState(false);
  const [search, setSearch] = useState('');
  const [stage, setStage] = useState('');
  const [handler, setHandler] = useState('');
  const [team, setTeam] = useState([]);

  const loadClients = useCallback(async () => {
    try {
      const response = await axios.get(`${API}/clients`);
      setClients(response.data);
      setFailed(false);
    } catch (error) {
      setFailed(true);
      toast.error(errorText(error, 'Could not load clients'));
    }
  }, []);

  useEffect(() => { loadClients(); }, [loadClients]);

  useEffect(() => {
    if (!seesAll) return;
    axios.get(`${API}/team`)
      .then((response) => setTeam(response.data))
      .catch((error) => toast.error(errorText(error, 'Could not load the processing team')));
  }, [seesAll]);

  const usedStages = useMemo(
    () => [...new Set((clients || []).map((c) => c.current_stage).filter(Boolean))].sort(),
    [clients]
  );
  const handlers = useMemo(
    () => [...new Set((clients || []).map((c) => c.handled_by).filter(Boolean))].sort(),
    [clients]
  );
  const stageSuggestions = useMemo(() => [...new Set([...DEFAULT_STAGES, ...usedStages])], [usedStages]);

  const visible = useMemo(() => {
    const term = search.trim().toLowerCase();
    return (clients || []).filter((c) =>
      (!stage || c.current_stage === stage) &&
      (!handler || c.handled_by === handler) &&
      (!term || [c.name, c.phone_number, c.email].some((v) => String(v || '').toLowerCase().includes(term)))
    );
  }, [clients, search, stage, handler]);

  return (
    <div className={`plog ${clientId ? 'has-client' : ''}`}>
      <datalist id="plog-stages">
        {stageSuggestions.map((s) => <option key={s} value={s} />)}
      </datalist>

      <aside className="plog-list">
        <h1>Processing Log</h1>
        <div className="plog-search">
          <FiSearch aria-hidden />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search name, phone or email"
            aria-label="Search clients"
          />
        </div>
        <select value={stage} onChange={(e) => setStage(e.target.value)} aria-label="Filter by stage">
          <option value="">All stages</option>
          {usedStages.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        {seesAll && (
          <select value={handler} onChange={(e) => setHandler(e.target.value)} aria-label="Filter by team member">
            <option value="">All team members</option>
            {handlers.map((h) => <option key={h} value={h}>{h}</option>)}
          </select>
        )}
        <p className="plog-muted">
          {clients ? `${visible.length} of ${clients.length} clients` : failed ? 'Could not load clients' : 'Loading clients...'}
        </p>
        <ul>
          {visible.map((c) => (
            <li key={c.id}>
              <button
                type="button"
                className={String(c.id) === clientId ? 'active' : ''}
                onClick={() => navigate(`/processing-log/${c.id}`)}
              >
                <strong>{c.name}</strong>
                {c.current_stage && <span className="plog-stage">{c.current_stage}</span>}
                {seesAll && c.handled_by && <span className="plog-muted">Handled by {c.handled_by}</span>}
                <span className="plog-muted">
                  {c.last_update_at
                    ? `${c.last_contact_type || c.last_note || 'Stage updated'} · ${formatDateTime(c.last_update_at)}`
                    : 'No updates yet'}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </aside>

      <div className="plog-main">
        {clientId ? (
          <>
            <button type="button" className="plog-link plog-back" onClick={() => navigate('/processing-log')}>
              <FiArrowLeft /> All clients
            </button>
            <ClientLog key={clientId} clientId={clientId} onChanged={loadClients} seesAll={seesAll} team={team} />
          </>
        ) : (
          <div className="plog-empty">Choose a client to see their details and activity.</div>
        )}
      </div>
    </div>
  );
};

const ProcessingLog = () => {
  const { user } = useAuth();
  return canAccessProcessingLog(user) ? <ProcessingLogPage seesAll={seesWholeProcessingLog(user)} /> : <Navigate to="/" replace />;
};

export default ProcessingLog;
