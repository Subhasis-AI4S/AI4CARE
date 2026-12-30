import React, { useState, useEffect } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { HeartPulse, LogOut, ClipboardList, FileCheck2, CheckCircle2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { SuggestiveQaIntake } from '../components/SuggestiveQaIntake';

const API_BASE = import.meta.env.VITE_API_URL || '';

interface Visit {
  id: number;
  complaint: string;
  status: string;
  created_at: string;
  clinic_name: string;
  approved_for_patient: boolean;
  qa_pairs?: { question: string; answer: string }[];
  summary: {
    chief_complaint: string;
    history_of_presenting_illness: string;
    key_findings: any[];
    assessment_notes: string;
    suggested_medications: any[];
    suggested_tests: any[];
  } | null;
}

const formatItem = (item: any): string => {
  if (typeof item === 'string') return item;
  if (item && typeof item === 'object') {
    const parts = [item.name || item.medication || item.test || item.title, item.dosage, item.frequency, item.duration, item.notes].filter(Boolean);
    return parts.join(' • ') || JSON.stringify(item);
  }
  return String(item);
};

export const PatientPortal: React.FC = () => {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const clinicId = searchParams.get('clinic') || localStorage.getItem('patient_clinic_id') || '';

  const [patient, setPatient] = useState<{ fullName: string; mobileNumber: string } | null>(null);
  const [clinicName, setClinicName] = useState('');
  const [activeTab, setActiveTab] = useState<'intake' | 'visits'>(clinicId ? 'intake' : 'visits');
  const [visits, setVisits] = useState<Visit[]>([]);

  // Pre-visit intake state
  const [age, setAge] = useState('');
  const [gender, setGender] = useState('Male');
  const [language, setLanguage] = useState('en');
  const [complaint, setComplaint] = useState('');
  const [showQaIntake, setShowQaIntake] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);

  const authHeaders = () => {
    const token = localStorage.getItem('patient_token');
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  };

  useEffect(() => {
    if (clinicId) {
      localStorage.setItem('patient_clinic_id', clinicId);
      fetch(`${API_BASE}/api/portal/clinic/${encodeURIComponent(clinicId)}`)
        .then(r => (r.ok ? r.json() : null))
        .then(d => d?.name && setClinicName(d.name))
        .catch(() => {});
    }

    fetch(`${API_BASE}/api/portal/me`, { headers: authHeaders(), credentials: 'include' })
      .then(r => {
        if (r.status === 401 || r.status === 403) {
          navigate(clinicId ? `/patient/login?clinic=${encodeURIComponent(clinicId)}` : '/patient/login');
          return null;
        }
        return r.json();
      })
      .then(d => d && setPatient(d))
      .catch(() => navigate('/patient/login'));

    loadVisits();
  }, [clinicId]);

  const loadVisits = () => {
    fetch(`${API_BASE}/api/portal/visits`, { headers: authHeaders(), credentials: 'include' })
      .then(r => (r.ok ? r.json() : { visits: [] }))
      .then(d => setVisits(d.visits || []))
      .catch(() => {});
  };

  const handleStartIntake = (e: React.FormEvent) => {
    e.preventDefault();
    if (!complaint.trim()) return toast.error('Please describe your main symptom or reason for visit.');
    if (!clinicId) return toast.error('Missing clinic invite link.');
    setShowQaIntake(true);
  };

  const handleQaComplete = async (qaAnswers: { question: string; answer: string; category: string }[]) => {
    if (submitting || !clinicId || !complaint.trim()) return;
    setSubmitting(true);
    try {
      const res = await fetch(`${API_BASE}/api/portal/intake`, {
        method: 'POST',
        headers: authHeaders(),
        credentials: 'include',
        body: JSON.stringify({ tenantId: clinicId, age, gender, complaint, qaPairs: qaAnswers }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Submission failed');
      toast.success('Pre-visit intake sent to your clinic!');
      setShowQaIntake(false);
      setSubmitted(true);
      loadVisits();
    } catch (e: any) {
      toast.error(e.message || 'Failed to submit intake');
    } finally {
      setSubmitting(false);
    }
  };

  const handleLogout = async () => {
    await fetch(`${API_BASE}/api/portal/logout`, { method: 'POST', credentials: 'include' });
    localStorage.removeItem('patient_token');
    navigate('/patient/login');
  };

  return (
    <div className="min-h-screen bg-slate-50">
      <header className="bg-white border-b border-slate-200 px-4 py-3">
        <div className="max-w-4xl mx-auto flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-teal-600 text-white flex items-center justify-center">
              <HeartPulse className="w-5 h-5" />
            </div>
            <div>
              <p className="font-bold text-slate-900 text-sm">{clinicName || 'AI4CARE Patient Portal'}</p>
              {patient && <p className="text-xs text-slate-500">{patient.fullName} • {patient.mobileNumber}</p>}
            </div>
          </div>
          <button onClick={handleLogout} className="text-xs text-slate-600 hover:text-red-600 flex items-center gap-1.5 font-medium">
            <LogOut className="w-4 h-4" /> Sign Out
          </button>
        </div>
      </header>

      <main className="max-w-4xl mx-auto p-4 sm:p-6 space-y-6">
        <div className="flex gap-2 bg-white p-1.5 rounded-xl border border-slate-200 w-fit">
          {clinicId && (
            <button
              onClick={() => setActiveTab('intake')}
              className={`px-4 py-2 rounded-lg text-sm font-medium flex items-center gap-2 ${
                activeTab === 'intake' ? 'bg-teal-600 text-white' : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              <ClipboardList className="w-4 h-4" /> Pre-Visit Intake
            </button>
          )}
          <button
            onClick={() => setActiveTab('visits')}
            className={`px-4 py-2 rounded-lg text-sm font-medium flex items-center gap-2 ${
              activeTab === 'visits' ? 'bg-teal-600 text-white' : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            <FileCheck2 className="w-4 h-4" /> My Visits ({visits.length})
          </button>
        </div>

        {activeTab === 'intake' && clinicId && (
          <div className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm">
            {submitted ? (
              <div className="text-center py-8 space-y-3">
                <CheckCircle2 className="w-12 h-12 text-teal-600 mx-auto" />
                <h2 className="text-lg font-bold text-slate-900">Pre-Visit Intake Submitted</h2>
                <p className="text-sm text-slate-600">Your doctor at {clinicName || 'the clinic'} will review this before your consultation.</p>
                <button
                  onClick={() => { setSubmitted(false); setComplaint(''); setShowQaIntake(false); setActiveTab('visits'); }}
                  className="px-4 py-2 bg-teal-600 text-white rounded-xl text-sm font-medium"
                >
                  View My Visits
                </button>
              </div>
            ) : showQaIntake ? (
              <div className="space-y-4">
                <SuggestiveQaIntake
                  language={language}
                  onComplete={handleQaComplete}
                  onCancel={() => setShowQaIntake(false)}
                />
                {submitting && (
                  <p className="text-center text-sm text-teal-600 font-medium">Submitting your pre-visit intake...</p>
                )}
              </div>
            ) : (
              <form onSubmit={handleStartIntake} className="space-y-4">
                <h2 className="text-lg font-bold text-slate-900">Pre-Visit Health Intake</h2>
                <p className="text-xs text-slate-500">This helps your doctor prepare for your visit. It is not a medical diagnosis.</p>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">Age</label>
                    <input type="number" required value={age} onChange={e => setAge(e.target.value)} placeholder="e.g. 34" className="w-full px-3 py-2 border border-slate-200 rounded-xl text-sm" />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">Gender</label>
                    <select value={gender} onChange={e => setGender(e.target.value)} className="w-full px-3 py-2 border border-slate-200 rounded-xl text-sm">
                      <option>Male</option>
                      <option>Female</option>
                      <option>Other</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">Language</label>
                    <select value={language} onChange={e => setLanguage(e.target.value)} className="w-full px-3 py-2 border border-slate-200 rounded-xl text-sm">
                      <option value="en">English</option>
                      <option value="hi">Hindi (हिन्दी)</option>
                      <option value="bn">Bengali (বাংলা)</option>
                    </select>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">What brings you in today?</label>
                  <input
                    type="text"
                    required
                    value={complaint}
                    onChange={e => setComplaint(e.target.value)}
                    placeholder="e.g. Fever and cough for 3 days"
                    className="w-full px-3 py-2.5 border border-slate-200 rounded-xl text-sm"
                  />
                </div>

                <button
                  type="submit"
                  className="w-full py-2.5 bg-teal-600 hover:bg-teal-700 text-white font-semibold rounded-xl flex items-center justify-center gap-2"
                >
                  Start Symptom Intake
                </button>
              </form>
            )}
          </div>
        )}

        {activeTab === 'visits' && (
          <div className="space-y-4">
            {visits.length === 0 ? (
              <div className="bg-white rounded-2xl border border-slate-200 p-8 text-center text-sm text-slate-500">
                No visits found yet.
              </div>
            ) : (
              visits.map(v => (
                <div key={v.id} className="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-teal-700 bg-teal-50 px-2.5 py-1 rounded-full">{v.clinic_name}</span>
                    <span className="text-xs text-slate-400">{new Date(v.created_at).toLocaleDateString()}</span>
                  </div>
                  <h3 className="font-bold text-slate-900">{v.complaint}</h3>
                  <p className="text-xs text-slate-500 capitalize">Status: {v.status.replace(/_/g, ' ')}</p>

                  {v.qa_pairs && v.qa_pairs.length > 0 && (
                    <details className="mt-2 pt-2 border-t border-slate-100">
                      <summary className="text-xs font-semibold text-slate-600 cursor-pointer hover:text-teal-700">
                        View My Submitted Intake ({v.qa_pairs.length} Q&amp;A)
                      </summary>
                      <div className="mt-2 space-y-2 bg-slate-50 rounded-xl p-3">
                        {v.qa_pairs.map((qa, idx) => (
                          <div key={idx} className="text-xs">
                            <p className="font-semibold text-slate-700">{qa.question}</p>
                            <p className="text-slate-600">{qa.answer}</p>
                          </div>
                        ))}
                      </div>
                    </details>
                  )}

                  {v.approved_for_patient && v.summary ? (
                    <div className="mt-3 pt-3 border-t border-slate-100 space-y-3 text-sm text-slate-700">
                      <p className="text-xs font-semibold text-emerald-700">✓ Doctor-Approved Visit Summary</p>
                      {v.summary.history_of_presenting_illness && (
                        <div>
                          <p className="text-xs font-semibold text-slate-500 uppercase">Clinical History</p>
                          <p className="text-sm text-slate-800 whitespace-pre-line">{v.summary.history_of_presenting_illness}</p>
                        </div>
                      )}
                      {v.summary.assessment_notes && (
                        <div>
                          <p className="text-xs font-semibold text-slate-500 uppercase">Doctor's Notes</p>
                          <p className="text-sm text-slate-800 whitespace-pre-line">{v.summary.assessment_notes}</p>
                        </div>
                      )}
                      {v.summary.key_findings?.length > 0 && (
                        <div>
                          <p className="text-xs font-semibold text-slate-500 uppercase">Key Findings</p>
                          <ul className="list-disc list-inside text-xs text-slate-700 space-y-0.5">
                            {v.summary.key_findings.map((f, i) => <li key={i}>{formatItem(f)}</li>)}
                          </ul>
                        </div>
                      )}
                      {v.summary.suggested_medications?.length > 0 && (
                        <div className="bg-teal-50/70 border border-teal-100 rounded-xl p-3">
                          <p className="text-xs font-semibold text-teal-800 uppercase mb-1">Prescribed Medications</p>
                          <ul className="list-disc list-inside text-xs text-teal-900 space-y-0.5">
                            {v.summary.suggested_medications.map((m, i) => <li key={i}>{formatItem(m)}</li>)}
                          </ul>
                        </div>
                      )}
                      {v.summary.suggested_tests?.length > 0 && (
                        <div className="bg-blue-50/70 border border-blue-100 rounded-xl p-3">
                          <p className="text-xs font-semibold text-blue-800 uppercase mb-1">Recommended Tests</p>
                          <ul className="list-disc list-inside text-xs text-blue-900 space-y-0.5">
                            {v.summary.suggested_tests.map((t, i) => <li key={i}>{formatItem(t)}</li>)}
                          </ul>
                        </div>
                      )}
                    </div>
                  ) : (
                    <p className="text-xs text-amber-600 pt-1">Summary pending doctor review.</p>
                  )}
                </div>
              ))
            )}
          </div>
        )}
      </main>
    </div>
  );
};

