import { AuthProvider, ChatProvider, ProfileProvider } from '@pingo/core';
import { ScreenSkeleton } from '@pingo/ui';
import { lazy, Suspense, useEffect, useState, type ComponentType } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { BrowserRouter } from 'react-router-dom';

import { AppShell } from './app/AppShell.js';
import { IdentityFlow } from './features/auth/IdentityFlow.js';
import { PrivateAccessGate, RequireAuth, RequireGuest } from './features/auth/guards.js';
import { markOnboarded } from './features/auth/onboarded.js';
import { CallBoundary } from './features/calls/CallBoundary.js';
import { ConfirmProvider } from './components/ConfirmProvider.js';
import { CallProvider } from './features/calls/CallProvider.js';
import { CallLayer } from './features/calls/CallLayer.js';
import { MessageToastProvider } from './features/notifications/MessageToastProvider.js';
import { LiveUpdate } from './features/updates/LiveUpdate.js';
import { MediaOutboxRunner } from './features/chat/MediaOutboxRunner.js';
import { NotificationProvider } from './features/notifications/NotificationContext.js';
import { ProfileSetupFlow } from './features/profile/ProfileSetupFlow.js';
import { RequireProfile } from './features/profile/guards.js';
import { NotificationPrefsSync } from './features/settings/NotificationPrefsSync.js';
import { NewBuildNavigation } from './components/NewBuildNavigation.js';
import { RouteBoundary } from './components/RouteBoundary.js';
import { importWithRetry } from './lib/chunk-recovery.js';
import { AppLoader } from './features/loading/AppLoader.js';
import { releaseSplash, useSplashHold } from './features/loading/splash.js';
import { demoOn, demoServices } from './screens/dev/demo-services.js';
import { LiveProvider } from './features/live/LiveContext.js';
import { MusicLinkRoute } from './features/music/MusicLinkRoute.js';
import { UpdateNotice } from './features/updates/UpdateNotice.js';
import { DesktopUpdateNotice } from './features/updates/DesktopUpdateNotice.js';
import { SettingsProvider } from './features/settings/SettingsContext.js';
import { StickerProvider } from './features/stickers/StickerContext.js';
import { StoryProvider } from './features/stories/StoryContext.js';
import {
  SupabaseAuthService,
  SupabaseCallService,
  SupabaseChatService,
  SupabaseProfileService,
  SupabaseStoryService,
} from './lib/supabase/index.js';
/**
 * A screen fetched when somebody goes to it, rather than before they arrive.
 *
 * Every screen in this app was imported statically, which put all fifty-five of
 * them - settings, camera, stories, backup, the QR reader, the legal pages - in
 * one 2 MB chunk that had to arrive before the chat list could be drawn. On a
 * fast connection that is invisible. On 2G it is minutes of staring at nothing
 * to read a message, and it happens again after every deploy.
 *
 * Four screens stay eager because they are the whole of what a returning user
 * sees: the splash, the chat list and thread (one screen), and the two first-run
 * ones. Everything else costs a request the first time it is opened, and the
 * service worker precaches the lot in the background anyway - so the trade is
 * "first paint now, the rest while you read" rather than "wait for all of it".
 *
 * `React.lazy` wants a default export and this codebase uses named ones, which
 * is the whole of what this wrapper does.
 */
function lazyScreen<M extends Record<string, unknown>>(load: () => Promise<M>, name: keyof M) {
  // Through importWithRetry: React.lazy keeps a rejected factory forever, so a
  // chunk that failed once has to be retried here or never (chunk-recovery.ts).
  return lazy(async () => ({ default: (await importWithRetry(load))[name] as ComponentType }));
}

const CallsScreen = lazyScreen(() => import('./screens/CallsScreen.js'), 'CallsScreen');
const CameraScreen = lazyScreen(() => import('./screens/CameraScreen.js'), 'CameraScreen');
import { LockedChatsScreen } from './features/lock/LockedChatsScreen.js';
import { ChatsScreen } from './screens/ChatsScreen.js';
const CommunitiesScreen = lazyScreen(() => import('./screens/CommunitiesScreen.js'), 'CommunitiesScreen');
const PingoTvScreen = lazyScreen(() => import('./screens/PingoTvScreen.js'), 'PingoTvScreen');
const FollowRequestsScreen = lazyScreen(() => import('./screens/FollowRequestsScreen.js'), 'FollowRequestsScreen');
import { LiveProfile } from './features/profile/LiveProfile.js';
const DownloadScreen = lazyScreen(() => import('./screens/DownloadScreen.js'), 'DownloadScreen');
const ReferralLandingScreen = lazyScreen(
  () => import('./screens/ReferralLandingScreen.js'),
  'ReferralLandingScreen',
);
const PrivacyPolicyScreen = lazyScreen(() => import('./screens/PrivacyPolicyScreen.js'), 'PrivacyPolicyScreen');
const TermsScreen = lazyScreen(() => import('./screens/TermsScreen.js'), 'TermsScreen');
const NewChatScreen = lazyScreen(() => import('./screens/NewChatScreen.js'), 'NewChatScreen');
const ShareScreen = lazyScreen(() => import('./screens/ShareScreen.js'), 'ShareScreen');
const NewGroupScreen = lazyScreen(() => import('./screens/NewGroupScreen.js'), 'NewGroupScreen');
const JoinGroupScreen = lazyScreen(() => import('./screens/JoinGroupScreen.js'), 'JoinGroupScreen');
const NotificationsFeedScreen = lazyScreen(() => import('./screens/NotificationsScreen.js'), 'NotificationsScreen');
const EditProfileScreen = lazyScreen(() => import('./screens/EditProfileScreen.js'), 'EditProfileScreen');
const JourneyScreen = lazyScreen(() => import('./screens/JourneyScreen.js'), 'JourneyScreen');
const AchievementsScreen = lazyScreen(
  () => import('./screens/AchievementsScreen.js'),
  'AchievementsScreen',
);
const InviteScreen = lazyScreen(() => import('./screens/InviteScreen.js'), 'InviteScreen');
const MythicMissionScreen = lazyScreen(
  () => import('./screens/MythicMissionScreen.js'),
  'MythicMissionScreen',
);
const ProfileScreen = lazyScreen(() => import('./screens/ProfileScreen.js'), 'ProfileScreen');
const StoryArchiveScreen = lazyScreen(() => import('./screens/StoryArchiveScreen.js'), 'StoryArchiveScreen');
const SettingsScreen = lazyScreen(() => import('./screens/SettingsScreen.js'), 'SettingsScreen');
const AccountScreen = lazyScreen(() => import('./screens/settings/AccountScreen.js'), 'AccountScreen');
const ChangePasswordScreen = lazyScreen(() => import('./screens/settings/ChangePasswordScreen.js'), 'ChangePasswordScreen');
const AdvancedScreen = lazyScreen(() => import('./screens/settings/AdvancedScreen.js'), 'AdvancedScreen');
const AppearanceScreen = lazyScreen(() => import('./screens/settings/AppearanceScreen.js'), 'AppearanceScreen');
const CallsSettingsScreen = lazyScreen(() => import('./screens/settings/CallsSettingsScreen.js'), 'CallsSettingsScreen');
const MutedStoriesScreen = lazyScreen(() => import('./screens/settings/MutedStoriesScreen.js'), 'MutedStoriesScreen');
const CameraSettingsScreen = lazyScreen(() => import('./screens/settings/CameraSettingsScreen.js'), 'CameraSettingsScreen');
const ChatsSettingsScreen = lazyScreen(() => import('./screens/settings/ChatsSettingsScreen.js'), 'ChatsSettingsScreen');
const WallpaperScreen = lazyScreen(() => import('./screens/settings/WallpaperScreen.js'), 'WallpaperScreen');
const HelpScreen = lazyScreen(() => import('./screens/settings/HelpScreen.js'), 'HelpScreen');
const FeedbackScreen = lazyScreen(() => import('./screens/settings/FeedbackScreen.js'), 'FeedbackScreen');
const LanguageScreen = lazyScreen(() => import('./screens/settings/LanguageScreen.js'), 'LanguageScreen');
const NotificationsScreen = lazyScreen(() => import('./screens/settings/NotificationsScreen.js'), 'NotificationsScreen');
const PrivacyScreen = lazyScreen(() => import('./screens/settings/PrivacyScreen.js'), 'PrivacyScreen');
const AppLockScreen = lazyScreen(() => import('./screens/settings/AppLockScreen.js'), 'AppLockScreen');
const PushDebugScreen = lazyScreen(() => import('./screens/settings/PushDebugScreen.js'), 'PushDebugScreen');
const DevicesScreen = lazyScreen(() => import('./screens/settings/DevicesScreen.js'), 'DevicesScreen');
const RestoreHistoryScreen = lazyScreen(() => import('./screens/settings/RestoreHistoryScreen.js'), 'RestoreHistoryScreen');
const StorageScreen = lazyScreen(() => import('./screens/settings/StorageScreen.js'), 'StorageScreen');
import { IntroRoute } from './screens/IntroSlidesScreen.js';
import { OnboardingScreen } from './screens/OnboardingScreen.js';
import { SplashScreen } from './screens/SplashScreen.js';
const ControllingScreen = lazyScreen(() => import('./screens/settings/ControllingScreen.js'), 'ControllingScreen');
const ProfileLookLab = lazyScreen(() => import('./screens/dev/ProfileLookLab.js'), 'ProfileLookLab');
const VoxelQrLab = lazyScreen(() => import('./screens/dev/VoxelQrLab.js'), 'VoxelQrLab');
const InviteLab = lazyScreen(() => import('./screens/dev/InviteLab.js'), 'InviteLab');
const StatusLab = lazyScreen(() => import('./screens/dev/StatusLab.js'), 'StatusLab');
const SecurePhoneLab = lazyScreen(() => import('./screens/dev/SecurePhoneLab.js'), 'SecurePhoneLab');
const StoryLab = lazyScreen(() => import('./screens/dev/StoryLab.js'), 'StoryLab');
const CameraLab = lazyScreen(() => import('./screens/dev/CameraLab.js'), 'CameraLab');
const ToastFeelLab = lazyScreen(() => import('./screens/dev/ToastFeelLab.js'), 'ToastFeelLab');const RecoverCodeScreen = lazyScreen(() => import('./screens/auth/RecoverScreens.js'), 'RecoverCodeScreen');
const ResetPasswordScreen = lazyScreen(() => import('./screens/auth/RecoverScreens.js'), 'ResetPasswordScreen');
const GoogleConnectingScreen = lazyScreen(() => import('./screens/auth/GoogleConnectingScreen.js'), 'GoogleConnectingScreen');
const LoginMethodScreen = lazyScreen(() => import('./screens/auth/LoginMethodScreen.js'), 'LoginMethodScreen');
const LoginPasswordScreen = lazyScreen(() => import('./screens/auth/LoginPasswordScreen.js'), 'LoginPasswordScreen');
const LoginUsernameScreen = lazyScreen(() => import('./screens/auth/LoginUsernameScreen.js'), 'LoginUsernameScreen');
const LiveSetupScreen = lazyScreen(() => import('./features/live/LiveSetupScreen.js'), 'LiveSetupScreen');
const WrappedScreen = lazyScreen(() => import('./features/wrapped/WrappedScreen.js'), 'WrappedScreen');
const LiveHostScreen = lazyScreen(() => import('./features/live/LiveHostScreen.js'), 'LiveHostScreen');
const LiveGuestScreen = lazyScreen(() => import('./features/live/LiveGuestScreen.js'), 'LiveGuestScreen');
const LiveViewerScreen = lazyScreen(() => import('./features/live/LiveViewerScreen.js'), 'LiveViewerScreen');
const MeetNewScreen = lazyScreen(() => import('./features/meet/MeetNewScreen.js'), 'MeetNewScreen');
const MeetScreen = lazyScreen(() => import('./features/meet/MeetScreen.js'), 'MeetScreen');
const NameScreen = lazyScreen(() => import('./screens/setup/NameScreen.js'), 'NameScreen');
const PermissionsScreen = lazyScreen(() => import('./screens/setup/PermissionsScreen.js'), 'PermissionsScreen');
const PhotoScreen = lazyScreen(() => import('./screens/setup/PhotoScreen.js'), 'PhotoScreen');
const UsernameScreen = lazyScreen(() => import('./screens/setup/UsernameScreen.js'), 'UsernameScreen');

/**
 * Route map and composition root.
 *
 * This is the one file that names concrete implementations. `SupabaseAuthService`
 * is constructed here and injected into `AuthProvider`; every screen below
 * depends on `@pingo/core`'s `AuthService` interface and could not name Supabase
 * if it wanted to. `ChatService` keeps the same arrangement, still on its mock  - 
 * identity is real, message data is not, and the two boundaries move
 * independently by design.
 *
 * ## The route groups
 *
 * | Group | Guard | Screens |
 * | --- | --- | --- |
 * | Pre-session | `RequireGuest` | Welcome, Log In, both identifier steps, both password steps |
 * | Google | none - see below | The § 5.1 interstitial |
 * | The product | `RequireAuth` | Everything inside `AppShell` |
 *
 * Sign-up and log-in are both `IdentityFlow` layouts: an identifier step, then a
 * password step that reads what the first one collected. Both are guarded now
 * that no step creates a session before its last action - the mid-flow
 * authenticated state that once forced sign-up to stay open is gone with the
 * verification step.
 *
 * `/auth/google` is deliberately outside both guards. It is the *return* URL for
 * the OAuth redirect, so it is entered signed out and left signed in; under
 * `RequireGuest` the arriving session would bounce it to Home before it could
 * record which method was used, and under `RequireAuth` it could never be
 * reached to start the redirect at all.
 *
 * `/chats` and `/chats/:conversationId` still resolve to one screen: on a phone
 * it shows the list or the thread, on a desktop both. One component, because
 * they are one experience.
 */
/** A lazy screen in flight. At launch that is still opening, so it keeps the splash up. */
function RouteFallback() {
  useSplashHold();
  return <ScreenSkeleton />;
}

export function App() {
  // Once mounted, the splash goes as soon as nothing is holding it.
  useEffect(() => releaseSplash(), []);
  /*
   * Constructed once, lazily. A module-scope `new SupabaseAuthService()` would
   * run `getSupabaseClient()` at import time and take the whole bundle down on a
   * missing environment variable - the failure mode `client.ts` was written to
   * avoid.
   */
  const [services] = useState(() => {
    try {
      if (import.meta.env.DEV && demoOn()) return { ...(demoServices() as unknown as {
        auth: SupabaseAuthService; profile: SupabaseProfileService; chat: SupabaseChatService;
        story: SupabaseStoryService; call: SupabaseCallService;
      }), error: undefined };
      return {
        auth: new SupabaseAuthService(),
        profile: new SupabaseProfileService(),
        chat: new SupabaseChatService(),
        story: new SupabaseStoryService(),
        call: new SupabaseCallService(),
        error: undefined,
      };
    } catch (error) {
      return {
        auth: undefined,
        profile: undefined,
        chat: undefined,
        story: undefined,
        call: undefined,
        error: error as Error,
      };
    }
  });

  /*
   * Read-only diagnostics, reachable from the console.
   *
   * `deltaReport` and `rowStoreReport` were both written to be inspected on a
   * real device with real data rather than argued about - that is what their
   * comments say. Neither had a caller and neither was exposed, so in a built
   * bundle there was no way to read either, and milestone 3 could not be
   * diagnosed from the deployed app at all (see docs/performance-baseline.md
   * § 8). Both only hand back counters the service already keeps: nothing is
   * read from storage, nothing is sent, and nothing changes.
   */
  /*
   * The platform's long-press menu, refused on media only.
   *
   * Holding a photo or a video on a phone opens the browser's own sheet - Open
   * image, Copy, Download, Search, Share - which is what somebody gets for
   * resting a thumb on a picture to look at it.
   *
   * Cancelling `contextmenu` is the half that works on Android; the CSS half
   * (`-webkit-touch-callout`) is the one iOS listens to, and neither covers the
   * other. One listener at the root rather than a handler on every `<img>`,
   * because the per-component version reached two of them and missed the photo
   * bubble, the viewer, the story and the link card.
   *
   * Scoped to media so a long press on text still offers copy, and so the
   * desktop right-click menu - reload, back, inspect - is untouched everywhere
   * except on a picture.
   */
  useEffect(() => {
    const refuse = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'IMG' || tag === 'VIDEO') event.preventDefault();
    };
    document.addEventListener('contextmenu', refuse);
    return () => document.removeEventListener('contextmenu', refuse);
  }, []);

  useEffect(() => {
    const chat = services.chat;
    if (!chat) return undefined;

    const target = window as unknown as { __pingo?: Record<string, () => unknown> };
    target.__pingo = {
      delta: () => chat.deltaReport(),
      rowStore: () => chat.rowStoreReport(),
    };
    return () => {
      delete target.__pingo;
    };
  }, [services.chat]);

  if (
    !services.auth ||
    !services.profile ||
    !services.chat ||
    !services.story ||
    !services.call
  ) {
    return <ConfigurationError error={services.error} />;
  }

  return (
    /*
      Outermost, and outside auth on purpose: theme and accent apply to the
      splash and the sign-in screens too, which a signed-out user sees first.
    */
    <SettingsProvider>
    {/*
      `?loading` renders the opening loader on its own, and nothing else.

      That screen only exists while the app is connecting, which on a good
      connection is a frame or two - so the one state hardest to judge is the
      one nobody can hold still long enough to look at.

      Inside `SettingsProvider` and nowhere higher, because the web is drawn in
      `--color-brand` and the accent setting is what rewrites it. Above this it
      previewed in the default ink, which is a truthful picture of the shape and
      a lie about the colour.
    */}
    {typeof window !== 'undefined' && window.location.search.includes('loading') ? (
      <div className="grid h-full place-items-center bg-page">
        <AppLoader label="Loading" />
      </div>
    ) : (
    <>
    {/*
      Outside auth, because logging out is one of the things it asks about - a
      confirmation that unmounts with the session could not survive its own
      question.
    */}
    <ConfirmProvider>
    {/*
      Outside auth, because being behind on builds has nothing to do with being
      signed in - and somebody logged out on an old APK is exactly who needs
      telling.
    */}
    <UpdateNotice />
    {/* A newer web build is live: move to it (see LiveUpdate). */}
    <LiveUpdate />
    <AuthProvider
      service={services.auth}
      /*
       * Records that this device has an account, which is what lets the splash
       * send a signed-out returning user to Log In rather than back through
       * Welcome (docs/01 § 3).
       */
      onAuthenticated={markOnboarded}
    >
      {/*
        Inside auth, because a profile only exists for a signed-in user; outside
        the router, because the guards need to read it while deciding routes.
      */}
      <NotificationPrefsSync />
      <ProfileProvider service={services.profile}>
        {/*
          Real conversations and messages, over Realtime. The mock is gone from
          the running app - `MockChatService` stays in `@pingo/core` for the
          styleguide and for tests, which is what it was always for.
        */}
        <StickerProvider>
        <StoryProvider service={services.story}>
        <LiveProvider>
        <ChatProvider service={services.chat}>
        {/*
          Calls sit above the router, not inside it: a call is not a place you
          navigate to, and answering one must not lose the screen you were on.
        */}
        <NotificationProvider>
        {/* Photos and videos queued from a chat keep sending from any screen. */}
        <MediaOutboxRunner />
        <CallProvider service={services.call}>
        <BrowserRouter>
          {/*
            Inside the router (needs location + navigate) and CallProvider
            (suppresses banners during a live call). Portal host for floating
            message toasts when a new message arrives outside the open thread.
          */}
          <MessageToastProvider>
          {/*
            Nothing is drawn while a lazy screen is being fetched.

            The screens that matter are eager, so this only ever covers a
            navigation somebody just asked for - and on a cached load the chunk
            is already on disk and this never renders at all. A spinner here
            would flash on every settings tap on a fast connection, which is a
            worse thing to have than a blank beat on a slow one.
          */}
          {/*
            Outside Suspense, because what it is here to catch is the lazy
            import itself failing - and an unhandled one takes the whole
            application down to a white page with no way back. See RouteBoundary
            for what that looked like and why refreshing did not clear it.
          */}
          <NewBuildNavigation />
          <RouteBoundary>
          {/*
            Not `null`, which is what this was.

            Fifty screens here are lazy, and this boundary wraps every one of
            them - so while a chunk was in flight the route rendered nothing
            and the dock went with it. On a fast connection that is a frame; on
            2G it is the same blank page the app used to start on, arriving
            when somebody taps Settings.
          */}
          <Suspense fallback={<RouteFallback />}>
          {/*
            Open to one address while the move is being checked over. Wraps the
            whole router because the question is whether somebody may see the
            app at all, and that answer cannot depend on which route they
            arrived on. Off with one constant in `private-access.ts`.
          */}
          <PrivateAccessGate>
          <Routes>
            <Route path="/" element={<SplashScreen />} />

            {/*
              Pre-auth intro carousel. Outside RequireGuest so @piuxxh can
              Preview while signed in (`?replay=1`). Anonymous users land here
              from splash; first-time cannot Skip (handled in the screen).
            */}
            {/*
              The five intro slides are retired: a first open goes from the
              splash straight to Welcome. The route stays so old links and
              Controlling's replay (`?replay=1`) still land somewhere useful.
            */}
            <Route path="/intro" element={<IntroRoute />} />

            {/*
              Public, and outside every guard.

              These were nested under `RequireGuest`, which exists to bounce a
              *signed-in* visitor to Home - so tapping "Learn more" from the
              install banner sent the user straight back to the chat list, and
              the Terms and Privacy links in the footer did the same thing.

              None of the three is pre-session content. A download page is for
              people with an account as much as without one, and terms nobody
              signed in can open are terms nobody can re-read after agreeing to
              them.
            */}
            <Route path="/download" element={<DownloadScreen />} />
            <Route path="/terms" element={<TermsScreen />} />
            <Route path="/privacy" element={<PrivacyPolicyScreen />} />
            {/*
              A referral link, which is for somebody who has no account yet -
              so it is public for the same reason the download page is. It
              records the code and hands straight over to the splash, which
              already knows where a visitor belongs. See `ReferralLandingScreen`.
            */}
            <Route path="/r/:code" element={<ReferralLandingScreen />} />
            {/*
              Dev-only pressure test for floating message banners. Unauthenticated
              on purpose so the lab opens without a session. Not linked from UI.
            */}
            {import.meta.env.DEV && (
              <Route path="/dev/toast-lab" element={<ToastFeelLab />} />
            )}
            {import.meta.env.DEV && (
              <Route path="/dev/profile-lab" element={<ProfileLookLab />} />
            )}
            {import.meta.env.DEV && (
              <Route path="/dev/qr-lab" element={<VoxelQrLab />} />
            )}
            {import.meta.env.DEV && (
              <Route path="/dev/invite-lab" element={<InviteLab />} />
            )}
            {import.meta.env.DEV && (
              <Route path="/dev/status-lab" element={<StatusLab />} />
            )}
            {import.meta.env.DEV && (
              <Route path="/dev/secure-lab" element={<SecurePhoneLab />} />
            )}
            {import.meta.env.DEV && (
              <Route path="/dev/story-lab" element={<StoryLab />} />
            )}
            {import.meta.env.DEV && (
              <Route path="/dev/camera-lab" element={<CameraLab />} />
            )}

            {/* Pre-session. A signed-in visitor is sent to Home. */}
            <Route element={<RequireGuest />}>
              {/*
                The branding board's onboarding screen, unchanged. Its two
                buttons are the only way into auth: Get Started opens the
                sign-up method rows, Log In opens the returning-user ones.
              */}
              <Route path="/welcome" element={<OnboardingScreen />} />

              {/*
                No `/signup` chooser any more - Welcome is the chooser. Old
                links and anything still in somebody's history land there
                rather than on a dead route.
              */}
              {/*
                Phone sign-up and phone sign-in are gone (2026-11-14): Google is the only way to make an account. Old links
                and history entries land on Welcome; an account made with a phone number comes back by username and
                password (`username-login` falls back to the number for the accounts that have no email).
              */}
              <Route path="/signup/*" element={<Navigate to="/welcome" replace />} />
              <Route path="/signup" element={<Navigate to="/welcome" replace />} />
              <Route path="/login" element={<LoginMethodScreen />} />
              <Route path="/login/phone" element={<Navigate to="/login/username" replace />} />

              <Route
                path="/login"
                element={
                  <IdentityFlow
                    entryPaths={['/login/username']}
                    fallback="/login"
                  />
                }
              >
                <Route path="username" element={<LoginUsernameScreen />} />
                <Route path="password" element={<LoginPasswordScreen />} />
              </Route>
            </Route>

            {/* Both legs of the Google redirect. See the note above. */}
            <Route path="/auth/google" element={<GoogleConnectingScreen />} />

            {/*
              Forgot password. Outside RequireGuest because the right code signs
              the tab in, and the guest guard would send it away from its own
              next step - see RecoverScreens.
            */}
            <Route path="/recover" element={<RecoverCodeScreen />} />

            {/*
              Profile setup. Signed in, but deliberately *not* behind
              `RequireProfile` - these are the screens that create the profile,
              so requiring one would be a loop.
            */}
            <Route element={<RequireAuth />}>
              <Route path="/recover/password" element={<ResetPasswordScreen />} />
              <Route path="/setup" element={<ProfileSetupFlow />}>
                <Route path="name" element={<NameScreen />} />
                <Route path="username" element={<UsernameScreen />} />
                <Route path="photo" element={<PhotoScreen />} />
                <Route path="permissions" element={<PermissionsScreen />} />
              </Route>
            </Route>

            {/* The product. Needs a session *and* a finished profile. */}
            <Route element={<RequireAuth />}>
              <Route element={<RequireProfile />}>
                {/*
                  Between signing in and the chat list. Outside the shell: it
                  is closed from its own corner button, and a tab bar under it
                  would make it read as a page you wandered onto.
                */}
                <Route path="/invite" element={<InviteScreen />} />
                {/*
                  The arcade is closed for now ("The Last Stitch" is coming in
                  its place). Old invite links and saved URLs land on Chats
                  instead of opening a game.
                */}
                <Route path="/arcade" element={<Navigate to="/" replace />} />
                {/*
                  Live: fullscreen, outside the shell like the camera's gate.
                  `/live/setup` and `/live/host/:liveId` sit before the dynamic
                  viewer segment so "setup" is never read as a live id.
                */}
                {/* Pingo Wrapped: fullscreen, outside the shell, like a story. */}
                <Route path="/wrapped" element={<WrappedScreen />} />
                <Route path="/live/setup" element={<LiveSetupScreen />} />
                <Route path="/live/host/:liveId" element={<LiveHostScreen />} />
                <Route path="/live/guest/:liveId" element={<LiveGuestScreen />} />
                <Route path="/live/:liveId" element={<LiveViewerScreen />} />
                {/* Meetings: `new` before the code, so it is never read as one. */}
                <Route path="/meet/new" element={<MeetNewScreen />} />
                <Route path="/meet/:code" element={<MeetScreen />} />
                <Route element={<AppShell />}>
                  <Route path="/chats" element={<ChatsScreen />} />
                  {/* A shared playlist, album or artist: PINGO Music, open on it. */}
                  <Route path="/music" element={<MusicLinkRoute />} />
                  {/*
                    Before the dynamic segment. React Router ranks static paths
                    higher anyway, but relying on that leaves "new" one careless
                    reorder away from being read as a conversation id.
                  */}
                  <Route path="/chats/locked" element={<LockedChatsScreen />} />
                  <Route path="/chats/new" element={<NewChatScreen />} />
                  <Route path="/share" element={<ShareScreen />} />
                  <Route path="/chats/new-group" element={<NewGroupScreen />} />
                  <Route path="/join/:code" element={<JoinGroupScreen />} />
                  <Route path="/chats/:conversationId" element={<ChatsScreen />} />
                  <Route path="/calls" element={<CallsScreen />} />
                  <Route path="/camera" element={<CameraScreen />} />
                  <Route path="/tv/*" element={<PingoTvScreen />} />
                  <Route path="/communities" element={<CommunitiesScreen />} />
                  <Route path="/notifications" element={<NotificationsFeedScreen />} />
                  <Route path="/requests" element={<FollowRequestsScreen />} />
                  <Route path="/profile" element={<ProfileScreen />} />
                  {/* Before `:handle`, or "edit" would be read as a username. */}
                  <Route path="/profile/edit" element={<EditProfileScreen />} />
                  <Route path="/profile/journey" element={<JourneyScreen />} />
                  <Route path="/profile/mission" element={<MythicMissionScreen />} />
                  <Route path="/profile/achievements" element={<AchievementsScreen />} />
                  {/* Accepts a handle or a user id - see `ProfileService.find`. */}
                  <Route path="/profile/:handle" element={<ProfileScreen />} />
                  {/* Private, and owner-only by the read policy rather than by this route. */}
                  <Route path="/stories/archive" element={<StoryArchiveScreen />} />
                  <Route path="/settings" element={<SettingsScreen />} />
                  <Route path="/settings/account" element={<AccountScreen />} />
                  <Route path="/settings/password" element={<ChangePasswordScreen />} />
                  <Route path="/settings/appearance" element={<AppearanceScreen />} />
                  <Route path="/settings/notifications" element={<NotificationsScreen />} />
                  <Route path="/settings/notifications/debug" element={<PushDebugScreen />} />
                  <Route path="/settings/privacy" element={<PrivacyScreen />} />
                  <Route path="/settings/app-lock" element={<AppLockScreen />} />
                  <Route path="/settings/chats" element={<ChatsSettingsScreen />} />
                  <Route path="/settings/wallpaper" element={<WallpaperScreen />} />
                  <Route path="/settings/camera-snaps" element={<CameraSettingsScreen />} />
                  <Route path="/settings/calls" element={<CallsSettingsScreen />} />
                  <Route path="/settings/muted-stories" element={<MutedStoriesScreen />} />
                  <Route path="/settings/devices" element={<DevicesScreen />} />
                  {/*
                    Deliberately unlinked. Handed to the two accounts whose
                    account key was replaced on 2026-09-09; see the screen.
                  */}
                  <Route path="/settings/restore-history" element={<RestoreHistoryScreen />} />
                  <Route path="/settings/storage" element={<StorageScreen />} />
                  <Route path="/settings/language" element={<LanguageScreen />} />
                  <Route path="/settings/advanced" element={<AdvancedScreen />} />
                  <Route path="/settings/controlling" element={<ControllingScreen />} />
                  <Route path="/settings/help" element={<HelpScreen />} />
                  <Route path="/settings/feedback" element={<FeedbackScreen />} />
                </Route>
              </Route>
            </Route>

            {/*
              Unknown paths fall back to the product's home, not an error page.
              `RequireAuth` then sends a signed-out visitor somewhere they can
              actually act.
            */}
            <Route path="*" element={<Navigate to="/chats" replace />} />
          </Routes>
          </PrivateAccessGate>
          </Suspense>
          </RouteBoundary>
          </MessageToastProvider>
        </BrowserRouter>
        {/*
          Wrapped, because a render error here used to unmount the whole app.
          The page stays alive when React gives up, so the call's socket stays
          connected too - a blank screen on one side and a participant who
          looks fine on every other. See `CallBoundary`.
        */}
        <CallBoundary>
          <CallLayer />
        </CallBoundary>
        {/* Renders nothing. Keeps this session’s own profile live everywhere. */}
        <LiveProfile />
        </CallProvider>
        </NotificationProvider>
        </ChatProvider>
        </LiveProvider>
        </StoryProvider>
        </StickerProvider>
      </ProfileProvider>
    </AuthProvider>
    </ConfirmProvider>
    </>
    )}
    </SettingsProvider>
  );
}

/**
 * Shown when the Supabase client cannot be built at all.
 *
 * An operator's problem, not a user's - a missing `.env` - so it says exactly
 * what is wrong instead of rendering a blank page and leaving the message in a
 * console nobody has open.
 */
function ConfigurationError({ error }: { error?: Error }) {
  return (
    <div className="grid h-full place-items-center bg-brand-wash p-6">
      <div className="max-w-md rounded-lg bg-surface p-6 shadow-sm">
        <h1 className="text-h2 text-ink">PINGO can't start</h1>
        <p className="mt-3 whitespace-pre-line text-caption text-text-secondary">
          {error?.message ?? 'The Supabase client could not be created.'}
        </p>
      </div>
    </div>
  );
}
