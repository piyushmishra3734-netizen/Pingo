import { useChat } from '@pingo/core';
import { Avatar, cn } from '@pingo/ui';
import { Check, Link as LinkIcon, Search, Share2, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

import { pushBackHandler } from '../../native/back-stack.js';
import { getTmdbPosterUrl } from '../api/tmdb.js';
import type { TmdbMedia } from '../types.js';
import { tvShareBody, tvShareLink, tvShareOf } from '../tv-share.js';

/**
 * Share a movie or show from PINGO TV: your chats, each with its own Send,
 * an optional line to go with it, and Copy link / Share to… along the foot.
 *
 * What goes into the chat is an ordinary message with the title's link
 * (`tv-share.ts`), which the thread draws as a poster card with "Watch on
 * PINGO TV".
 */
export function TvShareSheet({ media, onClose }: { media: TmdbMedia; onClose: () => void }) {
  const { conversations, service } = useChat();
  const share = useMemo(() => tvShareOf(media), [media]);
  const [q, setQ] = useState('');
  const [note, setNote] = useState('');
  const [sent, setSent] = useState<Set<string>>(new Set());
  const [failed, setFailed] = useState<Set<string>>(new Set());
  const [toast, setToast] = useState('');

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Android's back closes this sheet, not the player or the title under it.
  useEffect(() => pushBackHandler(() => {
    onClose();
    return true;
  }), [onClose]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(''), 1800);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const chats = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return conversations
      .filter((c) => (c.kind === 'direct' || c.kind === 'group') && !c.archived)
      .filter((c) => !needle || c.title.toLowerCase().includes(needle))
      .slice(0, 60);
  }, [conversations, q]);

  const send = (conversationId: string) => {
    if (sent.has(conversationId)) return;
    setSent((s) => new Set(s).add(conversationId));
    setFailed((s) => {
      const n = new Set(s);
      n.delete(conversationId);
      return n;
    });
    void service.sendMessage({ conversationId, body: tvShareBody(share, note) }).catch(() => {
      setSent((s) => {
        const n = new Set(s);
        n.delete(conversationId);
        return n;
      });
      setFailed((s) => new Set(s).add(conversationId));
    });
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(tvShareLink(share));
      setToast('Link copied');
    } catch {
      setToast('Could not copy the link');
    }
  };

  const shareOut = async () => {
    const url = tvShareLink(share);
    if (typeof navigator.share !== 'function') return copy();
    try {
      await navigator.share({ title: share.title, text: `${share.title} on PINGO TV`, url });
    } catch {
      /* cancelled */
    }
  };

  const poster = getTmdbPosterUrl(share.poster, 'w185');

  return (
    <div className="fixed inset-0 z-[1010] flex items-end justify-center sm:items-center" role="dialog" aria-modal="true" aria-label={`Share ${share.title}`}>
      <div className="absolute inset-0 bg-black/55 animate-in fade-in" onClick={onClose} aria-hidden />
      <div className="relative flex max-h-[86dvh] w-full max-w-md flex-col overflow-hidden rounded-t-[20px] bg-surface text-ink shadow-2xl sm:rounded-[20px]">
        {/* What is being shared */}
        <div className="flex items-center gap-3 border-b border-line px-4 pb-3 pt-4">
          <div className="aspect-[2/3] w-11 shrink-0 overflow-hidden rounded-md bg-sunken">
            {poster && (
              <img
                src={poster}
                alt=""
                className="h-full w-full object-cover"
                onError={(e) => {
                  e.currentTarget.style.display = 'none';
                }}
              />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-[15px] font-semibold">{share.title}</p>
            <p className="text-caption text-text-secondary">
              {share.type === 'movie' ? 'Movie' : 'Series'}
              {share.year ? ` · ${share.year}` : ''} · PINGO TV
            </p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="grid size-9 place-items-center rounded-full text-text-secondary hover:bg-hover focus-ring">
            <X size={20} />
          </button>
        </div>

        {/* Search */}
        <div className="px-4 pt-3">
          <label className="flex items-center gap-2 rounded-xl bg-sunken px-3 py-2">
            <Search size={16} className="shrink-0 text-text-tertiary" aria-hidden />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search chats"
              aria-label="Search chats"
              className="min-w-0 flex-1 bg-transparent text-[15px] outline-none placeholder:text-text-tertiary"
            />
          </label>
        </div>

        {/* Chats */}
        <ul className="min-h-[8rem] flex-1 overflow-y-auto px-2 py-2">
          {chats.length === 0 && (
            <li className="px-3 py-8 text-center text-[14px] text-text-secondary">{q ? 'No chats match.' : 'No chats yet.'}</li>
          )}
          {chats.map((c) => {
            const done = sent.has(c.id);
            return (
              <li key={c.id} className="flex items-center gap-3 rounded-xl px-2 py-2">
                <Avatar name={c.title} id={c.id} size="sm" {...(c.avatarUrl ? { src: c.avatarUrl } : {})} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[15px] font-medium">{c.title}</p>
                  {failed.has(c.id) ? (
                    <p className="text-caption text-danger">Did not send - try again</p>
                  ) : c.kind === 'group' ? (
                    <p className="text-caption text-text-secondary">Group</p>
                  ) : null}
                </div>
                <button
                  type="button"
                  onClick={() => send(c.id)}
                  disabled={done}
                  className={cn(
                    'inline-flex min-w-[4.5rem] items-center justify-center gap-1 rounded-full px-4 py-1.5 text-[13px] font-semibold transition active:scale-95 focus-ring',
                    done ? 'bg-sunken text-text-secondary' : 'bg-brand text-white hover:brightness-110',
                  )}
                >
                  {done ? (
                    <>
                      <Check size={14} aria-hidden /> Sent
                    </>
                  ) : (
                    'Send'
                  )}
                </button>
              </li>
            );
          })}
        </ul>

        {/* A line with it, and the ways out of PINGO */}
        <div className="border-t border-line px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3">
          <input
            value={note}
            onChange={(e) => setNote(e.target.value.slice(0, 300))}
            placeholder="Add a message (optional)"
            aria-label="Add a message"
            className="w-full rounded-xl bg-sunken px-3 py-2 text-[15px] outline-none placeholder:text-text-tertiary"
          />
          <div className="mt-3 flex gap-2">
            <button type="button" onClick={() => void copy()} className="flex flex-1 items-center justify-center gap-2 rounded-xl bg-sunken py-2.5 text-[14px] font-semibold hover:bg-hover focus-ring">
              <LinkIcon size={16} aria-hidden /> Copy link
            </button>
            <button type="button" onClick={() => void shareOut()} className="flex flex-1 items-center justify-center gap-2 rounded-xl bg-sunken py-2.5 text-[14px] font-semibold hover:bg-hover focus-ring">
              <Share2 size={16} aria-hidden /> Share to…
            </button>
          </div>
        </div>

        {toast && (
          <div className="pointer-events-none absolute inset-x-0 top-3 flex justify-center">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-ink px-3 py-1.5 text-[13px] font-medium text-page shadow-lg">
              <LinkIcon size={13} aria-hidden /> {toast}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
