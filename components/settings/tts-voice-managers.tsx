'use client';

/**
 * The voices a user makes for voice-design and voice-clone providers (VoxCPM,
 * Qwen): kept per user, shown in the text-to-speech panel when the workspace
 * uses that provider.
 */
import { useState, useEffect, useRef } from 'react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { useI18n } from '@/lib/hooks/use-i18n';
import { useSettingsStore } from '@/lib/store/settings';
import { slotVoxCPMBackend } from '@/lib/audio/tts-selection';
import { useModelCapabilities } from '@/lib/model-settings/use-model-settings';
import { DEFAULT_TTS_VOICES, qwenVoiceNeedsReclone } from '@/lib/audio/constants';
import { Loader2, Mic, Square, Trash2, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { createLogger } from '@/lib/logger';
import { useTTSPreview } from '@/lib/audio/use-tts-preview';
import {
  getVoxCPMProviderOptions,
  normalizeQwenReferenceAudio,
  preserveRecordedVoiceName,
  normalizeVoxCPMReferenceAudio,
  validateVoxCPMReferenceAudio,
  VOXCPM_REFERENCE_AUDIO_MAX_SECONDS,
  useVoxCPMVoiceProfiles,
  useQwenVoiceProfiles,
} from '@/lib/audio/voxcpm-voices';
import {
  VOXCPM_TTS_PROVIDER_ID,
  getVoxCPMProfileVoiceId,
  voxCPMBackendSupportsReferenceAudio,
} from '@/lib/audio/voxcpm';
import { QWEN_MIN_REFERENCE_DURATION_SECONDS } from '@/lib/audio/wav-validate';
import { voiceFailureText } from './voice-failure-text';
import { SettingsGroup, SettingsNote, SettingsRow, SettingsSegments } from './settings-layout';
import { VoicePreviewButton } from './voice-preview-button';

const log = createLogger('VoiceClone');

export function VoxCPMVoiceManager() {
  const { t, locale } = useI18n();
  const { profiles, addPromptVoice, addCloneVoice, deleteVoice } = useVoxCPMVoiceProfiles();
  const ttsSpeed = useSettingsStore((state) => state.ttsSpeed);
  const { previewing, startPreview, stopPreview } = useTTSPreview();
  // The backend is the tts slot's provider option (openmaic.yml `options`).
  const voxcpmBackend = slotVoxCPMBackend(useModelCapabilities().tts);
  const supportsReferenceAudio = voxCPMBackendSupportsReferenceAudio(voxcpmBackend);

  const [createMode, setCreateMode] = useState<'prompt' | 'clone'>('prompt');
  const [promptName, setPromptName] = useState('');
  const [voicePrompt, setVoicePrompt] = useState('');
  const [cloneName, setCloneName] = useState('');
  const [clonePromptText, setClonePromptText] = useState('');
  const [cloneVoicePrompt, setCloneVoicePrompt] = useState('');
  const [cloneFile, setCloneFile] = useState<File | null>(null);
  const [saving, setSaving] = useState<'prompt' | 'clone' | null>(null);
  const [isRecordingReference, setIsRecordingReference] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [previewingVoiceId, setPreviewingVoiceId] = useState<string | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordingChunksRef = useRef<Blob[]>([]);
  const recordingStreamRef = useRef<MediaStream | null>(null);
  const recordingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopRecordingTimer = () => {
    if (recordingTimerRef.current) {
      clearInterval(recordingTimerRef.current);
      recordingTimerRef.current = null;
    }
  };

  const stopRecordingStream = () => {
    recordingStreamRef.current?.getTracks().forEach((track) => track.stop());
    recordingStreamRef.current = null;
  };

  const startReferenceRecording = async () => {
    if (isRecordingReference) return;
    if (
      typeof navigator === 'undefined' ||
      typeof MediaRecorder === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      toast.error(t('settings.voxcpmRecordingUnsupported'));
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : undefined;
      const mediaRecorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      recordingChunksRef.current = [];
      recordingStreamRef.current = stream;
      mediaRecorderRef.current = mediaRecorder;

      mediaRecorder.ondataavailable = (event) => {
        if (event.data.size > 0) recordingChunksRef.current.push(event.data);
      };
      mediaRecorder.onstop = () => {
        void (async () => {
          const type = mediaRecorder.mimeType || 'audio/webm';
          const blob = new Blob(recordingChunksRef.current, { type });
          if (blob.size > 0) {
            try {
              const referenceAudio = await normalizeVoxCPMReferenceAudio(
                blob,
                `voxcpm-reference-${Date.now()}.webm`,
              );
              const file = new File([referenceAudio.blob], referenceAudio.name, {
                type: referenceAudio.mimeType,
              });
              setCloneFile(file);
              if (!cloneName.trim()) setCloneName(t('settings.voxcpmRecordedVoiceName'));
            } catch (error) {
              log.error('Reading a recorded sample failed:', error);
              toast.error(voiceFailureText(t, error, 'settings.voxcpmRecordingFailed'));
            }
          }
          recordingChunksRef.current = [];
          setIsRecordingReference(false);
          setRecordingSeconds(0);
          stopRecordingTimer();
          stopRecordingStream();
        })();
      };

      mediaRecorder.start();
      setIsRecordingReference(true);
      setRecordingSeconds(0);
      recordingTimerRef.current = setInterval(() => {
        setRecordingSeconds((seconds) => {
          const nextSeconds = seconds + 1;
          if (nextSeconds >= VOXCPM_REFERENCE_AUDIO_MAX_SECONDS) {
            stopReferenceRecording();
          }
          return nextSeconds;
        });
      }, 1000);
    } catch (error) {
      setIsRecordingReference(false);
      stopRecordingTimer();
      stopRecordingStream();
      toast.error(
        error instanceof Error ? error.message : t('settings.voxcpmRecordingStartFailed'),
      );
    }
  };

  const stopReferenceRecording = () => {
    if (mediaRecorderRef.current?.state === 'recording') {
      mediaRecorderRef.current.stop();
    }
  };

  useEffect(() => {
    return () => {
      stopRecordingTimer();
      if (mediaRecorderRef.current?.state === 'recording') {
        mediaRecorderRef.current.stop();
      }
      stopRecordingStream();
    };
  }, []);

  useEffect(() => {
    if (!previewing) setPreviewingVoiceId(null);
  }, [previewing]);

  const handlePreviewVoice = async (voiceId: string) => {
    if (previewingVoiceId === voiceId) {
      stopPreview();
      setPreviewingVoiceId(null);
      return;
    }

    setPreviewingVoiceId(voiceId);
    try {
      const providerOptions = await getVoxCPMProviderOptions(voiceId, {
        backend: voxcpmBackend,
        role: 'teacher',
        locale,
      });
      await startPreview({
        text: t('settings.ttsTestTextDefault'),
        providerId: VOXCPM_TTS_PROVIDER_ID,
        voice: voiceId,
        speed: ttsSpeed,
        providerOptions,
      });
    } catch (error) {
      setPreviewingVoiceId(null);
      toast.error(voiceFailureText(t, error, 'settings.voxcpmPreviewFailed'));
    }
  };

  const handleAddPromptVoice = async () => {
    if (!promptName.trim() || !voicePrompt.trim()) return;
    setSaving('prompt');
    try {
      await addPromptVoice({
        name: promptName,
        voicePrompt,
      });
      setPromptName('');
      setVoicePrompt('');
      toast.success(t('settings.voxcpmVoiceSaved'));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('settings.voxcpmVoiceSaveFailed'));
    } finally {
      setSaving(null);
    }
  };

  const handleCloneFileChange = async (file: File | null) => {
    if (!file) {
      setCloneFile(null);
      return;
    }
    try {
      await validateVoxCPMReferenceAudio(file);
      setCloneFile(file);
    } catch (error) {
      setCloneFile(null);
      log.error('Reading a sample failed:', error);
      toast.error(voiceFailureText(t, error, 'settings.voxcpmReferenceAudioInvalid'));
    }
  };

  const handleAddCloneVoice = async () => {
    if (!cloneName.trim() || !cloneFile) return;
    setSaving('clone');
    try {
      await addCloneVoice({
        name: cloneName,
        referenceAudio: cloneFile,
        referenceAudioName: cloneFile.name,
        referenceAudioMimeType: cloneFile.type,
        promptText: clonePromptText,
        voicePrompt: cloneVoicePrompt,
      });
      setCloneName('');
      setClonePromptText('');
      setCloneVoicePrompt('');
      setCloneFile(null);
      toast.success(t('settings.voxcpmCloneSaved'));
    } catch (error) {
      log.error('Saving a cloned voice failed:', error);
      toast.error(voiceFailureText(t, error, 'settings.voxcpmCloneSaveFailed'));
    } finally {
      setSaving(null);
    }
  };

  return (
    <>
      <SettingsGroup title={t('settings.voxcpmVoicesTitle')} list>
        <SettingsRow
          list
          // It sends the role's description to the user's own service.
          label={
            <span
              title={`${t('settings.voxcpmAutoVoiceDescription')} ${t('settings.voxcpmAutoVoicePrivacyNote')}`}
            >
              {t('settings.voxcpmAutoVoice')}
            </span>
          }
        >
          {t('toolbar.default')}
        </SettingsRow>
        {profiles.map((profile) => {
          const voiceId = getVoxCPMProfileVoiceId(profile.id);
          const clone = profile.kind === 'clone';
          const usable = !clone || supportsReferenceAudio;
          return (
            <VoiceProfileRow
              key={profile.id}
              title={profile.name}
              detail={(clone ? profile.referenceAudioName : profile.voicePrompt) || ''}
              warning={usable ? undefined : t('settings.voxcpmCloneUnsupportedDetail')}
              previewing={usable && previewingVoiceId === voiceId}
              onPreview={usable ? () => handlePreviewVoice(voiceId) : undefined}
              onDelete={async () => {
                await deleteVoice(profile.id);
              }}
            />
          );
        })}
      </SettingsGroup>

      <SettingsGroup
        title={t('settings.voxcpmAddVoice')}
        aside={
          <SettingsSegments
            label={t('settings.voxcpmAddVoice')}
            value={createMode}
            options={[
              { value: 'prompt', label: t('settings.voxcpmFromDescription') },
              { value: 'clone', label: t('settings.voxcpmClone') },
            ]}
            onChange={setCreateMode}
          />
        }
        note={
          createMode === 'clone' && (
            <>
              {t('settings.voxcpmReferenceAudioLimitHint')}
              {!supportsReferenceAudio && <> {t('settings.voxcpmCloneSaveOnly')}</>}
            </>
          )
        }
      >
        {createMode === 'prompt' ? (
          <div className="space-y-3 py-3">
            <Input
              value={promptName}
              onChange={(e) => setPromptName(e.target.value)}
              aria-label={t('settings.voxcpmVoiceNamePlaceholder')}
              placeholder={t('settings.voxcpmVoiceNamePlaceholder')}
            />
            <Textarea
              value={voicePrompt}
              onChange={(e) => setVoicePrompt(e.target.value)}
              aria-label={t('settings.voxcpmFromDescription')}
              placeholder={t('settings.voxcpmPromptPlaceholder')}
              className="min-h-20 resize-none"
            />
            <Button
              onClick={handleAddPromptVoice}
              disabled={saving === 'prompt' || !promptName.trim() || !voicePrompt.trim()}
            >
              {saving === 'prompt' && <Loader2 className="animate-spin" />}
              {t('settings.voxcpmAddVoice')}
            </Button>
          </div>
        ) : (
          <div className="space-y-3 py-3">
            <SampleFields
              name={cloneName}
              onName={setCloneName}
              file={cloneFile}
              onFile={handleCloneFileChange}
              recordingSeconds={isRecordingReference ? recordingSeconds : undefined}
              onRecord={isRecordingReference ? stopReferenceRecording : startReferenceRecording}
            />
            <Textarea
              value={clonePromptText}
              onChange={(e) => setClonePromptText(e.target.value)}
              aria-label={t('settings.voxcpmReferenceTextPlaceholder')}
              placeholder={t('settings.voxcpmReferenceTextPlaceholder')}
              className="min-h-16 resize-none"
            />
            <Input
              value={cloneVoicePrompt}
              onChange={(e) => setCloneVoicePrompt(e.target.value)}
              aria-label={t('settings.voxcpmVoiceDescriptionPlaceholder')}
              placeholder={t('settings.voxcpmVoiceDescriptionPlaceholder')}
            />
            <Button
              onClick={handleAddCloneVoice}
              disabled={saving === 'clone' || !cloneName.trim() || !cloneFile}
            >
              {saving === 'clone' && <Loader2 className="animate-spin" />}
              {t('settings.voxcpmAddClone')}
            </Button>
          </div>
        )}
      </SettingsGroup>
    </>
  );
}

/**
 * `cloneTarget` is the target the server says saved clones must match. Saved
 * voices cloned for another target are marked as soon as the manager mounts;
 * without a target nothing is guessed in the browser.
 */
export function QwenVoiceCloneManager({ cloneTarget }: { cloneTarget?: string }) {
  const { t } = useI18n();
  const { profiles, addCloneVoice, deleteVoice } = useQwenVoiceProfiles();
  const ttsVoiceProviderId = useSettingsStore((state) => state.ttsVoiceProviderId);
  const ttsVoice = useSettingsStore((state) => state.ttsVoice);
  const ttsSpeed = useSettingsStore((state) => state.ttsSpeed);
  const setTTSVoice = useSettingsStore((state) => state.setTTSVoice);
  const { previewing, startPreview, stopPreview } = useTTSPreview();

  const [name, setName] = useState('');
  const [referenceFile, setReferenceFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [previewingVoiceId, setPreviewingVoiceId] = useState<string | null>(null);
  // Preview answers override the reported target only until settings refresh
  // with a different target: true asks for a re-clone, false means it played.
  const [recloneVerdicts, setRecloneVerdicts] = useState<Record<string, boolean>>({});
  const previewRequestRef = useRef(0);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordingChunksRef = useRef<Blob[]>([]);
  const recordingStreamRef = useRef<MediaStream | null>(null);
  const recordingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopRecordingTimer = () => {
    if (recordingTimerRef.current) {
      clearInterval(recordingTimerRef.current);
      recordingTimerRef.current = null;
    }
  };

  const stopRecordingStream = () => {
    recordingStreamRef.current?.getTracks().forEach((track) => track.stop());
    recordingStreamRef.current = null;
  };

  const failureText = (error: unknown) =>
    voiceFailureText(t, error, 'settings.qwenCloneSaveFailed', {
      minSeconds: QWEN_MIN_REFERENCE_DURATION_SECONDS,
    });

  const normalizeFile = async (file: File): Promise<File> => {
    const normalized = await normalizeQwenReferenceAudio(file, file.name);
    return new File([normalized.blob], normalized.name, { type: normalized.mimeType });
  };

  const handleFileChange = async (file: File | null) => {
    if (!file) {
      setReferenceFile(null);
      return;
    }
    try {
      setReferenceFile(await normalizeFile(file));
    } catch (error) {
      setReferenceFile(null);
      log.error('Reading a sample failed:', error);
      toast.error(failureText(error));
    }
  };

  const startRecording = async () => {
    if (isRecording) return;
    if (
      typeof navigator === 'undefined' ||
      typeof MediaRecorder === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      toast.error(t('settings.qwenCloneUnsupported'));
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : undefined;
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      recordingChunksRef.current = [];
      recordingStreamRef.current = stream;
      mediaRecorderRef.current = recorder;
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) recordingChunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        void (async () => {
          try {
            const blob = new Blob(recordingChunksRef.current, {
              type: recorder.mimeType || 'audio/webm',
            });
            if (blob.size > 0) {
              const file = new File([blob], `qwen-reference-${Date.now()}.webm`, {
                type: blob.type,
              });
              setReferenceFile(await normalizeFile(file));
              setName((currentName) =>
                preserveRecordedVoiceName(currentName, t('settings.voxcpmRecordedVoiceName')),
              );
            }
          } catch (error) {
            log.error('Reading a recorded sample failed:', error);
            toast.error(failureText(error));
          } finally {
            recordingChunksRef.current = [];
            setIsRecording(false);
            setRecordingSeconds(0);
            stopRecordingTimer();
            stopRecordingStream();
          }
        })();
      };
      recorder.start();
      setIsRecording(true);
      setRecordingSeconds(0);
      recordingTimerRef.current = setInterval(() => {
        setRecordingSeconds((seconds) => {
          const nextSeconds = seconds + 1;
          if (nextSeconds >= 58 && mediaRecorderRef.current?.state === 'recording') {
            mediaRecorderRef.current.stop();
          }
          return nextSeconds;
        });
      }, 1000);
    } catch (error) {
      setIsRecording(false);
      stopRecordingTimer();
      stopRecordingStream();
      toast.error(error instanceof Error ? error.message : t('settings.qwenCloneUnsupported'));
    }
  };

  const stopRecording = () => {
    if (mediaRecorderRef.current?.state === 'recording') mediaRecorderRef.current.stop();
  };

  useEffect(() => {
    return () => {
      previewRequestRef.current += 1;
      stopRecordingTimer();
      if (mediaRecorderRef.current?.state === 'recording') mediaRecorderRef.current.stop();
      stopRecordingStream();
    };
  }, []);

  useEffect(() => {
    if (!previewing) setPreviewingVoiceId(null);
  }, [previewing]);

  const handleSave = async () => {
    if (!name.trim() || !referenceFile) return;
    setSaving(true);
    try {
      const voiceId = await addCloneVoice({ name, referenceAudio: referenceFile });
      // A new clone becomes the narration voice (this manager shows only while
      // the tts slot is Qwen).
      setTTSVoice(voiceId, 'qwen-tts');
      setName('');
      setReferenceFile(null);
      toast.success(t('settings.qwenCloneSaved'));
    } catch (error) {
      log.error('Saving a cloned voice failed:', error);
      toast.error(failureText(error));
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    previewRequestRef.current += 1;
    stopPreview();
    setPreviewingVoiceId(null);
    setRecloneVerdicts({});
  }, [cloneTarget, stopPreview]);

  const setRecloneVerdict = (voiceId: string, verdict: boolean | undefined) => {
    setRecloneVerdicts((current) => {
      const next = { ...current };
      if (verdict === undefined) delete next[voiceId];
      else next[voiceId] = verdict;
      return next;
    });
  };

  const needsReclone = (voiceId: string) =>
    recloneVerdicts[voiceId] ?? (!!cloneTarget && qwenVoiceNeedsReclone(voiceId, cloneTarget));

  const handlePreview = async (voiceId: string) => {
    const requestId = ++previewRequestRef.current;
    if (previewingVoiceId === voiceId) {
      stopPreview();
      setPreviewingVoiceId(null);
      return;
    }
    setPreviewingVoiceId(voiceId);
    try {
      await startPreview({
        text: t('settings.ttsTestTextDefault'),
        providerId: 'qwen-tts',
        voice: voiceId,
        speed: ttsSpeed,
      });
      if (requestId === previewRequestRef.current) setRecloneVerdict(voiceId, false);
    } catch (error) {
      if (requestId !== previewRequestRef.current) return;
      setPreviewingVoiceId(null);
      if (
        error instanceof Error &&
        (error as { errorCode?: string }).errorCode === 'QWEN_VC_RECLONE_REQUIRED'
      ) {
        setRecloneVerdict(voiceId, true);
      }
      toast.error(failureText(error));
    }
  };

  const handleDelete = async (voiceId: string) => {
    await deleteVoice(voiceId);
    setRecloneVerdict(voiceId, undefined);
    toast.warning(t('settings.qwenCloneDeleteWarning'));
    if (ttsVoiceProviderId === 'qwen-tts' && ttsVoice === voiceId) {
      setTTSVoice(DEFAULT_TTS_VOICES['qwen-tts'], 'qwen-tts');
    }
  };

  const recordingSupported =
    typeof navigator !== 'undefined' &&
    typeof MediaRecorder !== 'undefined' &&
    !!navigator.mediaDevices?.getUserMedia;

  return (
    <>
      <SettingsGroup
        title={t('settings.qwenCloneVoicesTitle')}
        list={profiles.length > 0}
        note={
          profiles.some(({ id }) => /^qwen(?:3)?-tts-vc-/iu.test(id)) && (
            <SettingsNote warn>
              <span role="status">{t('settings.qwenCloneMigrationHint')}</span>
            </SettingsNote>
          )
        }
      >
        {profiles.length ? (
          profiles.map((profile) => (
            <VoiceProfileRow
              key={profile.id}
              title={profile.name}
              detail={profile.referenceAudioName || profile.id}
              warning={
                needsReclone(profile.id) ? t('settings.qwenCloneRecloneRequired') : undefined
              }
              previewing={previewingVoiceId === profile.id}
              onPreview={() => handlePreview(profile.id)}
              onDelete={() => handleDelete(profile.id)}
            />
          ))
        ) : (
          <SettingsRow label={t('settings.voxcpmNoCustomVoices')} />
        )}
      </SettingsGroup>

      <SettingsGroup
        title={t('settings.voxcpmAddClone')}
        note={
          <>
            {t('settings.qwenCloneRefAudioHint')}
            {!recordingSupported && <> {t('settings.qwenCloneUnsupported')}</>}
          </>
        }
      >
        <div className="space-y-3 py-3">
          <SampleFields
            name={name}
            onName={setName}
            file={referenceFile}
            onFile={handleFileChange}
            recordingSeconds={isRecording ? recordingSeconds : undefined}
            canRecord={recordingSupported}
            onRecord={isRecording ? stopRecording : startRecording}
          />
          <Button onClick={handleSave} disabled={saving || !name.trim() || !referenceFile}>
            {saving && <Loader2 className="animate-spin" />}
            {t('settings.voxcpmAddClone')}
          </Button>
        </div>
      </SettingsGroup>
    </>
  );
}

/** A cloned voice's name and its sample: a file, or a recording made here. */
function SampleFields({
  name,
  onName,
  file,
  onFile,
  recordingSeconds,
  canRecord = true,
  onRecord,
}: {
  name: string;
  onName: (name: string) => void;
  file: File | null;
  onFile: (file: File | null) => void | Promise<void>;
  /** Set while a recording runs. */
  recordingSeconds?: number;
  canRecord?: boolean;
  onRecord: () => void;
}) {
  const { t } = useI18n();
  const fileInput = useRef<HTMLInputElement>(null);
  const recording = recordingSeconds !== undefined;
  return (
    <div className="flex flex-wrap gap-2">
      <Input
        value={name}
        onChange={(event) => onName(event.target.value)}
        aria-label={t('settings.voxcpmCloneVoiceNamePlaceholder')}
        placeholder={t('settings.voxcpmCloneVoiceNamePlaceholder')}
        className="min-w-40 flex-1"
      />
      <input
        ref={fileInput}
        type="file"
        accept="audio/*"
        className="hidden"
        onChange={(event) => {
          void onFile(event.target.files?.[0] || null);
          event.target.value = '';
        }}
      />
      <Button
        type="button"
        variant="outline"
        title={file?.name}
        onClick={() => fileInput.current?.click()}
      >
        <Upload />
        <span className="max-w-44 truncate">
          {file?.name ?? t('settings.voxcpmUploadReferenceAudio')}
        </span>
      </Button>
      <Button
        type="button"
        variant={recording ? 'destructive' : 'outline'}
        disabled={!canRecord}
        aria-label={recording ? t('settings.stopRecording') : undefined}
        onClick={onRecord}
      >
        {recording ? <Square /> : <Mic />}
        {recording ? formatRecordingTime(recordingSeconds) : t('settings.voxcpmRecord')}
      </Button>
    </div>
  );
}

function formatRecordingTime(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return `${minutes}:${remainingSeconds.toString().padStart(2, '0')}`;
}

function VoiceProfileRow({
  title,
  detail,
  warning,
  previewing,
  onPreview,
  onDelete,
}: {
  title: string;
  detail: string;
  /** Why the voice cannot be used as it is. */
  warning?: string;
  previewing?: boolean;
  onPreview?: () => void;
  onDelete: () => void | Promise<void>;
}) {
  const { t } = useI18n();
  return (
    <SettingsRow
      list
      label={<span title={detail}>{title}</span>}
      note={
        warning && (
          <span role="status" className="text-(--settings-warn-ink)">
            {warning}
          </span>
        )
      }
    >
      {onPreview && <VoicePreviewButton previewing={previewing} onClick={onPreview} />}
      <Button
        variant="ghost"
        size="icon-sm"
        onClick={() => void onDelete()}
        aria-label={t('settings.voxcpmDeleteVoice')}
        title={t('settings.voxcpmDeleteVoice')}
      >
        <Trash2 />
      </Button>
    </SettingsRow>
  );
}
