/**
 * Starting a meeting: now, or at a time. Public (the link lets you in) or
 * private (the link takes you to a waiting room). The link exists the moment
 * the meeting does, so a scheduled one can be sent days ahead.
 */

import { cn } from '@pingo/ui';
import { CalendarPlus, Check, Copy, Send, Video, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { createMeeting, meetingIcs, meetingLink, myMeetings, type MeetAccess, type Meeting } from './meet-service.js';

function when(ms: number): string {
  const date = new Date(ms);
  const today = new Date();
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();
  const clock = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (sameDay(date, today)) return `Today, ${clock}`;
  if (sameDay(date, tomorrow)) return `Tomorrow, ${clock}`;
  return `${date.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}, ${clock}`;
}

/** `datetime-local` wants local time without a zone. */
function localInput(ms: number): string {
  const date = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000);
  return date.toISOString().slice(0, 16);
}

function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: [T, string][]; onChange: (value: T) => void; label: string }) {
  return (
    <div className="flex rounded-full bg-white/[0.07] p-1" role="radiogroup" aria-label={label}>
      {options.map(([option, text]) => (
        <button
          key={option}
          type="button"
          role="radio"
          aria-checked={value === option}
          onClick={() => onChange(option)}
          className={cn('focus-ring h-9 flex-1 rounded-full text-[14px] font-semibold transition-colors duration-150', value === option ? 'bg-white text-black' : 'text-white/65')}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

export function LinkActions({ meeting }: { meeting: Meeting }) {
  const [copied, setCopied] = useState(false);
  const link = meetingLink(meeting.code);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
    } catch {
      // The link is on screen to select by hand.
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };
  const share = async () => {
    try {
      if (navigator.share) await navigator.share({ title: meeting.title || 'PINGO meeting', text: 'Join my PINGO meeting', url: link });
      else await copy();
    } catch {
      // Closed the sheet: nothing to do.
    }
  };
  const calendar = () => {
    if (!meeting.scheduledFor) return;
    const url = URL.createObjectURL(meetingIcs({ title: meeting.title, code: meeting.code, scheduledFor: meeting.scheduledFor }));
    const a = Object.assign(document.createElement('a'), { href: url, download: `${meeting.title || 'PINGO meeting'}.ics` });
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  };
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 rounded-2xl bg-white/[0.06] py-2 pr-2 pl-4">
        <span className="min-w-0 flex-1 truncate font-mono text-[14px] text-white/85 select-all">{link.replace(/^https?:\/\//, '')}</span>
        <button type="button" onClick={() => void copy()} className="focus-ring flex h-9 items-center gap-1.5 rounded-full bg-white px-3.5 text-[13px] font-semibold text-black">
          {copied ? <Check size={15} strokeWidth={2.25} /> : <Copy size={15} strokeWidth={2} />}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <div className="flex gap-2">
        <button type="button" onClick={() => void share()} className="focus-ring flex h-10 flex-1 items-center justify-center gap-2 rounded-full bg-white/[0.08] text-[14px] font-medium text-white">
          <Send size={16} strokeWidth={1.75} /> Share invite
        </button>
        {meeting.scheduledFor && (
          <button type="button" onClick={calendar} className="focus-ring flex h-10 flex-1 items-center justify-center gap-2 rounded-full bg-white/[0.08] text-[14px] font-medium text-white">
            <CalendarPlus size={16} strokeWidth={1.75} /> Add to calendar
          </button>
        )}
      </div>
    </div>
  );
}

export function MeetNewScreen() {
  const navigate = useNavigate();
  const [title, setTitle] = useState('');
  const [timing, setTiming] = useState<'now' | 'later'>('now');
  const [at, setAt] = useState(() => localInput(Math.ceil((Date.now() + 60 * 60 * 1000) / (15 * 60_000)) * 15 * 60_000));
  const [access, setAccess] = useState<MeetAccess>('public');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [made, setMade] = useState<Meeting>();
  const [upcoming, setUpcoming] = useState<Meeting[]>([]);

  useEffect(() => {
    void myMeetings().then(setUpcoming).catch(() => undefined);
  }, [made]);

  const create = async () => {
    if (busy) return;
    setError(undefined);
    const scheduled = timing === 'later' ? new Date(at) : undefined;
    if (scheduled && (Number.isNaN(scheduled.getTime()) || scheduled.getTime() < Date.now() - 60_000)) {
      setError('Pick a time that has not passed.');
      return;
    }
    setBusy(true);
    try {
      const meeting = await createMeeting({ title, access, ...(scheduled ? { scheduledFor: scheduled } : {}) });
      if (scheduled) setMade(meeting);
      else navigate(`/meet/${meeting.code}`, { replace: true });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn't create the meeting.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full flex-col overflow-y-auto bg-[#0b0c10] text-white">
      <div className="flex items-center justify-between px-4 pt-[max(0.875rem,env(safe-area-inset-top))]">
        <button type="button" aria-label="Close" onClick={() => navigate('/chats')} className="focus-ring grid size-10 place-items-center rounded-full bg-white/[0.07]">
          <X size={20} strokeWidth={1.75} />
        </button>
        <div className="flex rounded-full bg-white/[0.07] p-1 text-[13px] font-semibold">
          <button type="button" onClick={() => navigate('/live/setup', { replace: true })} className="focus-ring h-8 rounded-full px-4 text-white/65">
            Live
          </button>
          <span className="flex h-8 items-center rounded-full bg-white px-4 text-black">Meeting</span>
        </div>
        <span className="size-10" aria-hidden />
      </div>

      <div className="mx-auto w-full max-w-md flex-1 px-5 pt-8 pb-[max(1.5rem,env(safe-area-inset-bottom))]">
        {made ? (
          <div className="space-y-6">
            <div>
              <p className="text-[13px] text-white/50">Scheduled</p>
              <h1 className="mt-1 text-[24px] font-semibold text-balance">{made.title || 'PINGO meeting'}</h1>
              <p className="mt-1 text-[15px] text-white/70">{made.scheduledFor ? when(made.scheduledFor) : ''}</p>
              <p className="mt-1 text-[13px] text-white/45">{made.access === 'public' ? 'Anyone with the link can join' : 'People wait until you let them in'}</p>
            </div>
            <LinkActions meeting={made} />
            <div className="flex gap-2">
              <button type="button" onClick={() => setMade(undefined)} className="focus-ring h-12 flex-1 rounded-full bg-white/[0.08] text-[15px] font-semibold">
                Done
              </button>
              <button type="button" onClick={() => navigate(`/meet/${made.code}`)} className="focus-ring h-12 flex-1 rounded-full bg-white text-[15px] font-semibold text-black">
                Open now
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-7">
            <input
              value={title}
              onChange={(event) => setTitle(event.target.value.slice(0, 120))}
              placeholder="Meeting name"
              aria-label="Meeting name"
              className="w-full bg-transparent text-[26px] font-semibold text-white outline-none placeholder:text-white/30"
            />
            <section className="space-y-2.5">
              <p className="text-[13px] font-medium text-white/50">When</p>
              <Segmented label="When" value={timing} onChange={setTiming} options={[['now', 'Now'], ['later', 'Schedule']]} />
              {timing === 'later' && (
                <input
                  type="datetime-local"
                  value={at}
                  min={localInput(Date.now())}
                  onChange={(event) => setAt(event.target.value)}
                  aria-label="Date and time"
                  className="focus-ring h-12 w-full rounded-2xl bg-white/[0.07] px-4 text-[15px] text-white [color-scheme:dark] outline-none"
                />
              )}
            </section>
            <section className="space-y-2.5">
              <p className="text-[13px] font-medium text-white/50">Who can join</p>
              <Segmented label="Who can join" value={access} onChange={setAccess} options={[['public', 'Public'], ['private', 'Private']]} />
              <p className="px-1 text-[13px] text-white/45">
                {access === 'public' ? 'Anyone with the link joins straight away.' : 'People with the link wait until you let them in.'}
              </p>
            </section>
            {error && (
              <p role="alert" className="text-[13px] text-danger">
                {error}
              </p>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => void create()}
              className="focus-ring flex h-12 w-full items-center justify-center gap-2 rounded-full bg-white text-[16px] font-semibold text-black transition-opacity duration-150 active:opacity-75 disabled:opacity-50"
            >
              <Video size={18} strokeWidth={2} />
              {busy ? 'Creating' : timing === 'now' ? 'Start meeting' : 'Schedule'}
            </button>

            {upcoming.length > 0 && (
              <section className="space-y-1 pt-3">
                <p className="pb-1 text-[13px] font-medium text-white/50">Your meetings</p>
                {upcoming.map((meeting) => (
                  <button
                    key={meeting.id}
                    type="button"
                    onClick={() => navigate(`/meet/${meeting.code}`)}
                    className="focus-ring flex w-full items-center gap-3 rounded-2xl px-2 py-3 text-left transition-colors duration-150 hover:bg-white/[0.04]"
                  >
                    <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-white/[0.07]">
                      <Video size={18} strokeWidth={1.75} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[15px] font-medium">{meeting.title || 'PINGO meeting'}</span>
                      <span className="block text-[13px] text-white/50">
                        {meeting.scheduledFor && meeting.scheduledFor > Date.now() ? when(meeting.scheduledFor) : 'Open now'}
                        {meeting.access === 'private' ? ' · Private' : ''}
                      </span>
                    </span>
                  </button>
                ))}
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
