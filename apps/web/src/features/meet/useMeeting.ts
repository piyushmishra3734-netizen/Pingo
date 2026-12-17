/**
 * Everything a meeting screen reads from the database, kept live: the meeting
 * (locked, recording, ended), the people (the door, hands), and the chat.
 */

import { useCallback, useEffect, useState } from 'react';

import { getSupabaseClient } from '../../lib/supabase/client.js';
import {
  meetingFromRow,
  messageFromRow,
  messages as loadMessages,
  people as loadPeople,
  readMeeting,
  type Meeting,
  type MeetMessage,
  type MeetPerson,
} from './meet-service.js';

export function useMeeting(meetingId: string | undefined) {
  const [meeting, setMeeting] = useState<Meeting | undefined>();
  const [people, setPeople] = useState<MeetPerson[]>([]);
  const [chat, setChat] = useState<MeetMessage[]>([]);

  const refreshPeople = useCallback(async () => {
    if (!meetingId) return;
    setPeople(await loadPeople(meetingId).catch(() => []));
  }, [meetingId]);

  useEffect(() => {
    if (!meetingId) return;
    let active = true;
    void readMeeting(meetingId).then((row) => active && row && setMeeting(row));
    void loadPeople(meetingId).then((rows) => active && setPeople(rows)).catch(() => undefined);
    void loadMessages(meetingId).then((rows) => active && setChat(rows)).catch(() => undefined);

    const channel = getSupabaseClient()
      .channel(`pingo:meet:${meetingId}`)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'meetings', filter: `id=eq.${meetingId}` }, (payload) => {
        if (active) setMeeting(meetingFromRow(payload.new as Record<string, unknown>));
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'meeting_participants', filter: `meeting_id=eq.${meetingId}` }, () => {
        // Names come from profiles: re-read the list (it is small) rather than patch rows.
        if (active) void loadPeople(meetingId).then((rows) => active && setPeople(rows)).catch(() => undefined);
      })
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'meeting_messages', filter: `meeting_id=eq.${meetingId}` }, (payload) => {
        void messageFromRow(payload.new as Record<string, unknown>).then((message) => {
          if (!active) return;
          setChat((previous) => (previous.some((entry) => entry.id === message.id) ? previous : [...previous.slice(-199), message]));
        });
      })
      .subscribe();

    return () => {
      active = false;
      void getSupabaseClient().removeChannel(channel);
    };
  }, [meetingId]);

  const addMessage = useCallback((message: MeetMessage) => {
    setChat((previous) => (previous.some((entry) => entry.id === message.id) ? previous : [...previous.slice(-199), message]));
  }, []);

  return { meeting, setMeeting, people, chat, addMessage, refreshPeople };
}
