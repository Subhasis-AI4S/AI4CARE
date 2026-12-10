import React, { useState, useEffect } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { HeartPulse, LogOut, ClipboardList, FileCheck2, Send, Sparkles, CheckCircle2 } from 'lucide-react';
import toast from 'react-hot-toast';

const API_BASE = import.meta.env.VITE_API_URL || '';

interface Visit {
  id: number;
  complaint: string;
  status: string;
  created_at: string;
  clinic_name: string;
  approved_for_patient: boolean;
  summary: {
    chief_complaint: string;
    history_of_presenting_illness: string;
    key_findings: string;
    suggested_medications: string;
    suggested_tests: string;
  } | null;
}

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
  const [questions, setQuestions] = useState<string[]>([]);
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [loadingQs, setLoadingQs] = useState(false);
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

  const handleGenerateQuestions = async () => {
    if (!complaint.trim()) return toast.error('Please describe your main symptom or reason for visit.');
    if (!clinicId) return toast.error('Missing clinic invite link.');
    setLoadingQs(true);
    try {
      const res = await fetch(`${API_BASE}/api/portal/gemini/questions`, {
        method: 'POST',
        headers: authHeaders(),
        credentials: 'include',
        body: JSON.stringify({ complaint, language, tenantId: clinicId }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed');
      setQuestions(data.questions || []);
      setAnswers({});
    } catch (e: any) {
      toast.error(e.message || 'Could not load follow-up questions');
    } finally {
      setLoadingQs(false);
    }
  };

  const handleSubmitIntake = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!clinicId || !complaint.trim()) return;
    setSubmitting(true);
    try {
      const qaPairs = questions.map((q, idx) => ({ question: q, answer: answers[idx] || '' })).filter(qa => qa.answer.trim());
      const res = await fetch(`${API_BASE}/api/portal/intake`, {
        method: 'POST',
        headers: authHeaders(),
        credentials: 'include',
        body: JSON.stringify({ tenantId: clinicId, age, gender, complaint, qaPairs }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Submission failed');
      toast.success('Pre-visit intake sent to your clinic!');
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
                  onClick={() => { setSubmitted(false); setComplaint(''); setQuestions([]); setActiveTab('visits'); }}
                  className="px-4 py-2 bg-teal-600 text-white rounded-xl text-sm font-medium"
                >
                  View My Visits
                </button>
              </div>
            ) : (
              <form onSubmit={handleSubmitIntake} className="space-y-4">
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
                  <div className="flex gap-2">
                    <input
                      type="text"
                      required
                      value={complaint}
                      onChange={e => setComplaint(e.target.value)}
                      placeholder="e.g. Fever and cough for 3 days"
                      className="flex-1 px-3 py-2.5 border border-slate-200 rounded-xl text-sm"
                    />
                    <button
                      type="button"
                      onClick={handleGenerateQuestions}
                      disabled={loadingQs}
                      className="px-4 py-2 bg-slate-900 text-white rounded-xl text-sm font-medium flex items-center gap-1.5 disabled:opacity-50"
                    >
                      <Sparkles className="w-4 h-4" /> {loadingQs ? 'Loading...' : 'Next'}
                    </button>
                  </div>
                </div>

                {questions.length > 0 && (
                  <div className="space-y-3 pt-2 border-t border-slate-100">
                    <p className="text-xs font-semibold text-slate-600 uppercase tracking-wide">Follow-up Questions</p>
                    {questions.map((q, idx) => (
                      <div key={idx}>
                        <label className="block text-sm font-medium text-slate-800 mb-1">{idx + 1}. {q}</label>
                        <input
                          type="text"
                          value={answers[idx] || ''}
                          onChange={e => setAnswers({ ...answers, [idx]: e.target.value })}
                          placeholder="Your answer..."
                          className="w-full px-3 py-2 border border-slate-200 rounded-xl text-sm"
                        />
                      </div>
                    ))}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full py-2.5 bg-teal-600 hover:bg-teal-700 text-white font-semibold rounded-xl flex items-center justify-center gap-2 disabled:opacity-50"
                >
                  <Send className="w-4 h-4" /> {submitting ? 'Submitting...' : 'Submit Pre-Visit Intake'}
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

                  {v.approved_for_patient && v.summary ? (
                    <div className="mt-3 pt-3 border-t border-slate-100 space-y-2 text-sm text-slate-700">
                      <p className="text-xs font-semibold text-emerald-700">Doctor-Approved Visit Summary</p>
                      <p>{v.summary.history_of_presenting_illness}</p>
                      {v.summary.suggested_medications && (
                        <p className="text-xs"><strong>Medications:</strong> {v.summary.suggested_medications}</p>
                      )}
                      {v.summary.suggested_tests && (
                        <p className="text-xs"><strong>Tests:</strong> {v.summary.suggested_tests}</p>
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

