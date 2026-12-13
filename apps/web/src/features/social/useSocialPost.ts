import type { SocialLink } from '@pingo/core';
import { useEffect, useState } from 'react';

import { publicAppUrl } from '../../lib/public-origin.js';

/** What `/api/social` returns. Pictures are already proxied addresses. */
export interface SocialMedia {
  kind: 'photo' | 'video' | 'gif';
  src: string;
  /** Video only: files to try in order when one will not play. */
  sources?: string[];
  poster?: string;
  w?: number;
  h?: number;
}

export interface SocialPost {
  platform: 'x' | 'pinterest';
  url: string;
  author?: { name: string; handle?: string; avatar?: string; verified?: boolean; url?: string };
  text?: string;
  title?: string;
  createdAt?: string;
  stats?: { replies?: number; reposts?: number; likes?: number; views?: number };
  media: SocialMedia[];
  quote?: { author?: { name: string; handle?: string }; text?: string; media: SocialMedia[] };
}

/** Pictures come back as paths on this app, which an installed app has to point at the live site. */
export const assetUrl = (src: string): string => (src.startsWith('/api/') ? publicAppUrl(src) : src);

/** X's own video host: it refuses a file to any request that names another site as its Referer. */
export const X_VIDEO = /^https:\/\/video\.twimg\.com\/[^?#]+\.mp4(?:[?#]|$)/i;
const viaPingo = (src: string): string => assetUrl(`/api/social-video?u=${encodeURIComponent(src)}`);

/**
 * The files to try, in order. An X file goes first as it is, then once more
 * through this app's own server, before the next size: a refusal because of
 * the Referer fails every size alike, and the copy through the server carries
 * none, while a file too big for this phone fails both ways and moves on.
 */
export function videoFiles(media: Pick<SocialMedia, 'src' | 'sources'>): string[] {
  const direct = media.sources?.length ? media.sources : [media.src];
  const out: string[] = [];
  direct.forEach((src, i) => {
    out.push(src);
    if (i < 2 && X_VIDEO.test(src)) out.push(viaPingo(src));
  });
  return [...new Set(out)];
}

/**
 * One request per post per session, shared by every card showing it. The edge
 * and the browser's HTTP cache do the long-term remembering; this only stops a
 * re-render, or the same link twice in a thread, from asking again.
 */
const posts = new Map<string, Promise<SocialPost | null>>();

/**
 * Bumped when the answer's shape changes, so a phone or the edge holding an
 * older answer (pictures that never loaded, a 4K-only video) asks again.
 */
const VERSION = 2;

function endpoint(link: SocialLink): string {
  const path =
    link.platform === 'x'
      ? `/api/social?p=x&user=${encodeURIComponent(link.user ?? 'i')}&id=${link.id}`
      : link.short
        ? `/api/social?p=pin&short=${link.id}`
        : `/api/social?p=pin&id=${link.id}`;
  return `${path}&v=${VERSION}`;
}

function load(link: SocialLink): Promise<SocialPost | null> {
  const key = link.canonicalUrl;
  const hit = posts.get(key);
  if (hit) return hit;
  const request = fetch(publicAppUrl(endpoint(link)))
    .then((res) => (res.ok ? (res.json() as Promise<SocialPost>) : null))
    .catch(() => null)
    .then((post) => {
      // A miss is not kept: it was usually a hiccup, and the card offers a retry by remounting.
      if (!post) posts.delete(key);
      return post;
    });
  posts.set(key, request);
  return request;
}

export function useSocialPost(link: SocialLink): { post: SocialPost | null | undefined } {
  const [post, setPost] = useState<SocialPost | null | undefined>();
  useEffect(() => {
    let live = true;
    setPost(undefined);
    void load(link).then((found) => {
      if (live) setPost(found);
    });
    return () => {
      live = false;
    };
  }, [link]);
  return { post };
}
