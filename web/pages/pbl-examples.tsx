'use client';
import { newRequestId } from '@/lib/sandbox/request-id';
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useI18n } from '@/lib/hooks/use-i18n';
import { PendingAction } from '@/components/scene-renderers/pbl/v3/pending-action';
import { studyClient } from '@/lib/pbl/study-client';
export default function PBLExamples() {
  const { t } = useI18n(),
    navigate = useNavigate(),
    key = useRef<string>('');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [projects, setProjects] = useState<
    { ref: { id: string; version: string }; title: string; language: string }[]
  >([]);
  const [selected, setSelected] = useState('');
  useEffect(() => {
    let active = true;
    void studyClient
      .listPblSamples()
      .then(({ samples: items }) => {
        if (active) {
          setProjects(items);
          setSelected(items[0]?.ref.id ?? '');
        }
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, []);
  const open = async () => {
    setBusy(true);
    setError('');
    key.current ||= newRequestId();
    try {
      const result = await studyClient.createPblSample({
        idempotencyKey: key.current,
        body: {
          id: `pbl-${key.current}`,
          project: projects.find((p) => p.ref.id === selected)?.ref,
        },
      });
      navigate(`/classroom/${result.resource.id}`);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <main className="mx-auto max-w-2xl space-y-5 p-8">
      <h1 className="text-2xl font-semibold">{t('pblV3.title')}</h1>
      <p>{t('pblV3.sampleNotice')}</p>
      <label className="block">
        {t('pblV3.sampleSelect')}
        <select
          className="ml-3 rounded border p-2"
          disabled={busy}
          value={selected}
          onChange={(e) => {
            setSelected(e.target.value);
            key.current = '';
          }}
        >
          {projects.map((p) => (
            <option key={p.ref.id} value={p.ref.id}>
              {p.title} ({p.language})
            </option>
          ))}
        </select>
      </label>
      <button
        className="rounded border px-4 py-2 disabled:opacity-50"
        aria-label={t('pblV3.openSample')}
        aria-busy={busy}
        disabled={busy || !selected}
        onClick={() => void open()}
      >
        {busy ? <PendingAction action="open" /> : t('pblV3.openSample')}
      </button>
      {error && <p role="alert">{error}</p>}
    </main>
  );
}
