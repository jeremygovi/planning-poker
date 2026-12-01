import { useCallback, useEffect, useRef, useState } from 'react';
import { ABSTAIN_VALUE } from '../../shared/decks.js';
import { REACTION_EMOJIS, type ReactionEmoji } from '../../shared/reactions.js';
import type { DeckKey, HistoryItem, ParticipantView, ParticipationRole, ReactionView, RealtimeMessage, RoomSnapshot, RoomTheme, StoryView, TimerView, UserProfile } from '../../shared/types.js';
import { api, ApiClientError, realtimeUrl } from '../api.js';
import type { Locale, TFunction } from '../i18n.js';
import { playRoomSound, unlockRoomSounds } from '../sound.js';
import { profileMatches } from '../profile.js';
import { useErrorMessage } from '../useErrorMessage.js';
import { Avatar } from './Avatar.js';
import { TrainArt } from './TrainArt.js';

export function Room({
  slug, profile, onEditProfile, t, locale, navigate, onSessionExpired
}: {
  slug: string;
  profile: UserProfile;
  onEditProfile: () => void;
  t: TFunction;
  locale: Locale;
  navigate: (to: string) => void;
  onSessionExpired: () => void;
}) {
  const [snapshot, setSnapshot] = useState<RoomSnapshot | null>(null);
  const [error, setError] = useState('');
  const [connectionLost, setConnectionLost] = useState(false);
  const [celebrating, setCelebrating] = useState(false);
  const [reactions, setReactions] = useState<ReactionView[]>([]);
  const [reactionAnnouncement, setReactionAnnouncement] = useState('');
  const [localTheme, setLocalTheme] = useState<RoomTheme | null>(() => readLocalTheme(slug));
  const messageFor = useErrorMessage(t);
  const handleError = useCallback((reason: unknown) => setError(messageFor(reason)), [messageFor]);
  const joined = Boolean(snapshot?.me);
  const celebrationTimer = useRef<number | null>(null);
  const snapshotRef = useRef<RoomSnapshot | null>(null);
  const localThemeRef = useRef<RoomTheme | null>(localTheme);
  const reactionTimers = useRef(new Map<string, number>());

  const load = useCallback(async () => {
    try {
      let next = await api.room(slug);
      const savedToken = window.localStorage.getItem(membershipStorageKey(slug));
      if (!next.me && savedToken) {
        try { next = await api.rejoin(slug, savedToken); }
        catch { window.localStorage.removeItem(membershipStorageKey(slug)); }
      }
      if (next.me && !profileMatches(profile, next.me)) {
        await api.updateProfile(profile);
        next = await api.room(slug);
      }
      snapshotRef.current = next;
      setSnapshot(next);
      setError('');
    }
    catch (reason) {
      const message = messageFor(reason); setError(message);
      if (reason instanceof ApiClientError && reason.code === 'AUTH_REQUIRED') onSessionExpired();
    }
  }, [messageFor, onSessionExpired, profile, slug]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const nextTheme = readLocalTheme(slug);
    localThemeRef.current = nextTheme;
    setLocalTheme(nextTheme);
  }, [slug]);
  useEffect(() => {
    const unlock = () => unlockRoomSounds();
    window.addEventListener('pointerdown', unlock, { once: true });
    window.addEventListener('keydown', unlock, { once: true });
    return () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
  }, []);
  useEffect(() => {
    if (snapshot) document.documentElement.dataset.theme = localTheme ?? snapshot.room.theme;
  }, [localTheme, snapshot]);

  useEffect(() => () => {
    for (const timer of reactionTimers.current.values()) window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (!joined) return;
    let closed = false;
    let reconnectTimer: number | null = null;
    let socket: WebSocket | null = null;
    const connect = () => {
      socket = new WebSocket(realtimeUrl(slug));
      socket.addEventListener('open', () => setConnectionLost(false));
      socket.addEventListener('message', (message) => {
        const event = JSON.parse(String(message.data)) as RealtimeMessage;
        if (event.type === 'reaction.sent') {
          const reaction = event.payload;
          setReactions((current) => [...current.filter((item) => item.id !== reaction.id), reaction]);
          const currentSnapshot = snapshotRef.current;
          const from = currentSnapshot?.participants.find((participant) => participant.id === reaction.fromParticipantId)?.displayName ?? '';
          const target = currentSnapshot?.participants.find((participant) => participant.id === reaction.targetParticipantId)?.displayName ?? '';
          setReactionAnnouncement(t('reactionAnnouncement', { from, target, emoji: reaction.emoji }));
          const timer = window.setTimeout(() => {
            setReactions((current) => current.filter((item) => item.id !== reaction.id));
            reactionTimers.current.delete(reaction.id);
          }, 2_400);
          reactionTimers.current.set(reaction.id, timer);
          return;
        }
        const previous = snapshotRef.current;
        snapshotRef.current = event.payload;
        setSnapshot(event.payload);
        const effectiveTheme = localThemeRef.current ?? event.payload.room.theme;
        if (event.payload.room.soundEnabled) {
          if (event.type === 'story.started') playRoomSound('story-start', effectiveTheme);
          if (event.type === 'story.finalized') playRoomSound('finalized', effectiveTheme);
          if (event.type === 'timer.changed' && event.payload.story?.timer?.running && !previous?.story?.timer?.running) {
            playRoomSound('timer-start', effectiveTheme);
          }
        }
        if (event.type === 'story.revealed') {
          if (event.payload.story?.unanimous) {
            setCelebrating(true);
            if (event.payload.room.soundEnabled) playRoomSound('consensus', effectiveTheme);
            if (celebrationTimer.current) window.clearTimeout(celebrationTimer.current);
            celebrationTimer.current = window.setTimeout(() => setCelebrating(false), 3600);
          } else if (event.payload.room.soundEnabled) {
            playRoomSound('reveal', effectiveTheme);
          }
        }
      });
      socket.addEventListener('close', () => {
        if (closed) return;
        setConnectionLost(true);
        reconnectTimer = window.setTimeout(connect, 1400);
      });
    };
    connect();
    return () => {
      closed = true;
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      socket?.close();
    };
  }, [joined, slug, t]);

  const sendReaction = useCallback(async (targetParticipantId: string, emoji: ReactionEmoji) => {
    try { await api.react(slug, targetParticipantId, emoji); }
    catch (reason) { handleError(reason); }
  }, [handleError, slug]);

  if (!snapshot) return <main className="loading-screen"><TrainArt variant="empty" /><p>{error || t('loading')}</p></main>;
  if (!snapshot.me) return <JoinRoom snapshot={snapshot} profile={profile} t={t} onEditProfile={onEditProfile} onJoin={async (role) => {
    try {
      const joinedRoom = await api.join(slug, { ...profile, role });
      window.localStorage.setItem(membershipStorageKey(slug), joinedRoom.rejoinToken);
      snapshotRef.current = joinedRoom.snapshot;
      setSnapshot(joinedRoom.snapshot);
      setError('');
    }
    catch (reason) { setError(messageFor(reason)); }
  }} error={error} navigate={navigate} />;

  const effectiveTheme = localTheme ?? snapshot.room.theme;

  return (
    <main className="room-page">
      {connectionLost && <div className="connection-banner" role="status">{t('connectionLost')}</div>}
      <p className="sr-only" aria-live="polite">{reactionAnnouncement}</p>
      {celebrating && <Celebration theme={effectiveTheme} t={t} />}
      <section className="room-toolbar page">
        <button className="back-link" type="button" onClick={() => navigate('/')}><span>←</span>{t('backLobby')}</button>
        <div className="room-identity"><p>{t('roomCode', { code: snapshot.room.slug })}</p><h1>{snapshot.room.name}</h1></div>
        <div className="room-tools">
          <button className="button button-ghost compact" type="button" onClick={async (event) => {
            const button = event.currentTarget;
            try {
              const invitation = `${window.location.origin}/rooms/${encodeURIComponent(slug)}`;
              await navigator.clipboard.writeText(invitation);
              const old = button.textContent;
              button.textContent = t('copied');
              window.setTimeout(() => { button.textContent = old; }, 1200);
            } catch (reason) { setError(messageFor(reason)); }
          }}>↗ <span>{t('share')}</span></button>
          <>
            <label className="compact-select"><span>{t('theme')}</span><select value={effectiveTheme} onChange={(event) => {
              const theme = event.target.value as RoomTheme;
              localThemeRef.current = theme;
              setLocalTheme(theme);
              storeLocalTheme(slug, theme);
              document.documentElement.dataset.theme = theme;
            }}><option value="classic">{t('themeClassic')}</option><option value="train">{t('themeTrain')}</option><option value="station">{t('themeStation')}</option><option value="turbo">{t('themeTurbo')}</option></select></label>
            <label className="compact-select"><span>{t('deck')}</span><select value={snapshot.room.defaultDeckKey} title={snapshot.story ? t('deckNextRound') : ''} onChange={async (event) => {
              const defaultDeckKey = event.target.value as DeckKey;
              const next = { ...snapshot, room: { ...snapshot.room, defaultDeckKey } };
              snapshotRef.current = next;
              setSnapshot(next);
              try { await api.updateRoom(slug, { defaultDeckKey }); } catch (reason) { setError(messageFor(reason)); await load(); }
            }}><DeckOptions t={t} /></select></label>
            <button className={`sound-toggle ${snapshot.room.soundEnabled ? 'enabled' : ''}`} type="button" aria-pressed={snapshot.room.soundEnabled} aria-label={snapshot.room.soundEnabled ? t('soundOn') : t('soundOff')} title={snapshot.room.soundEnabled ? t('soundOn') : t('soundOff')} onClick={() => void api.updateRoom(slug, { soundEnabled: !snapshot.room.soundEnabled })}>
              <span aria-hidden="true">{snapshot.room.soundEnabled ? '♪' : '×'}</span><small>{snapshot.room.soundEnabled ? t('soundOn') : t('soundOff')}</small>
            </button>
            <button className={`toolbar-toggle auto-reveal-toggle ${snapshot.room.autoRevealEnabled ? 'enabled' : ''}`} type="button" aria-pressed={snapshot.room.autoRevealEnabled} aria-label={snapshot.room.autoRevealEnabled ? t('autoRevealOn') : t('autoRevealOff')} title={snapshot.room.autoRevealEnabled ? t('autoRevealOn') : t('autoRevealOff')} onClick={async () => {
              const autoRevealEnabled = !snapshot.room.autoRevealEnabled;
              const next = { ...snapshot, room: { ...snapshot.room, autoRevealEnabled } };
              snapshotRef.current = next;
              setSnapshot(next);
              try { await api.updateRoom(slug, { autoRevealEnabled }); } catch (reason) { setError(messageFor(reason)); await load(); }
            }}><span aria-hidden="true">3·2·1</span></button>
            <button className="toolbar-toggle role-toggle" type="button" aria-label={snapshot.me.role === 'voter' ? t('switchToObserver') : t('switchToVoter')} title={snapshot.me.role === 'voter' ? t('switchToObserver') : t('switchToVoter')} onClick={async () => {
              try {
                const next = await api.updateRole(slug, snapshot.me?.role === 'voter' ? 'observer' : 'voter');
                snapshotRef.current = next;
                setSnapshot(next);
              } catch (reason) { setError(messageFor(reason)); }
            }}><span aria-hidden="true">{snapshot.me.role === 'voter' ? '♠' : '◉'}</span><small>{snapshot.me.role === 'voter' ? t('voter') : t('observerBadge')}</small></button>
          </>
        </div>
      </section>
      {error && <div className="page banner banner-error" role="alert">{error}<button type="button" onClick={() => setError('')}>×</button></div>}
      <div className="page room-layout">
        <div className="room-main-column">
          <StoryArea
            snapshot={snapshot}
            theme={effectiveTheme}
            t={t}
            onSnapshot={(next) => { snapshotRef.current = next; setSnapshot(next); }}
            onError={handleError}
            reactions={reactions}
            onReact={sendReaction}
          />
        </div>
        <aside className="room-side-column">
          {!snapshot.story && <Participants snapshot={snapshot} reactions={reactions} onReact={sendReaction} t={t} />}
          <History key={slug} items={snapshot.history} roomTheme={effectiveTheme} t={t} locale={locale} onError={handleError} onChange={async (storyId, archived) => {
            setError('');
            if (storyId === null) await api.archiveHistory(slug);
            else await api.setHistoryArchived(slug, storyId, archived);
            await load();
          }} />
          {!snapshot.story && <button className="archive-button" type="button" onClick={async () => {
            if (!window.confirm(t('archiveConfirm'))) return;
            try { await api.archiveRoom(slug); navigate('/'); } catch (reason) { setError(messageFor(reason)); }
          }}>⌑ {t('archiveRoom')}</button>}
        </aside>
      </div>
    </main>
  );
}

function JoinRoom({ snapshot, profile, t, onEditProfile, onJoin, error, navigate }: {
  snapshot: RoomSnapshot;
  profile: UserProfile;
  t: TFunction;
  onEditProfile: () => void;
  onJoin: (role: ParticipationRole) => void;
  error: string;
  navigate: (to: string) => void;
}) {
  const [role, setRole] = useState<ParticipationRole>('voter');
  return (
    <main className="join-page page">
      <button className="back-link" type="button" onClick={() => navigate('/')}><span>←</span>{t('backLobby')}</button>
      <div className="join-layout">
        <section className="join-card">
          <p className="eyebrow">{t('joinEyebrow')}</p><h1>{t('joinTitle')}</h1><p className="room-destination">→ {snapshot.room.name} <code>{snapshot.room.slug}</code></p>
          <form onSubmit={(event) => { event.preventDefault(); onJoin(role); }}>
            <div className="join-profile"><Avatar avatar={profile.avatar} avatarImage={profile.avatarImage} size="large" /><span className="join-profile-copy"><small>{t('yourProfile')}</small><strong>{profile.displayName}</strong></span><button className="button button-ghost" type="button" onClick={onEditProfile}>{t('edit')}</button></div>
            <div className="role-choice" role="radiogroup">
              <label className={role === 'voter' ? 'selected' : ''}><input type="radio" name="role" checked={role === 'voter'} onChange={() => setRole('voter')} /><span className="role-icon">♠</span><strong>{t('voter')}</strong></label>
              <label className={role === 'observer' ? 'selected' : ''}><input type="radio" name="role" checked={role === 'observer'} onChange={() => setRole('observer')} /><span className="role-icon">◉</span><strong>{t('observer')}</strong></label>
            </div>
            {error && <p className="form-error" role="alert">{error}</p>}
            <button className="button button-primary button-large" type="submit">{t('board')} <span>→</span></button>
          </form>
        </section>
        <div className="join-visual"><TrainArt variant="hero" /><div className="ticket-stamp">{snapshot.room.slug}</div></div>
      </div>
    </main>
  );
}

function StoryArea({ snapshot, theme, t, onSnapshot, onError, reactions, onReact }: {
  snapshot: RoomSnapshot;
  theme: RoomTheme;
  t: TFunction;
  onSnapshot: (snapshot: RoomSnapshot) => void;
  onError: (reason: unknown) => void;
  reactions: ReactionView[];
  onReact: (targetParticipantId: string, emoji: ReactionEmoji) => void;
}) {
  const story = snapshot.story;
  if (!story) return <StartStory snapshot={snapshot} t={t} onSnapshot={onSnapshot} onError={onError} />;
  const link = urlInText(story.title);
  return (
    <>
      <article className="story-ticket">
        <div className="story-ticket-label"><span>{t('currentStory')}</span><b>{deckLabel(story.deckKey, t)}</b></div>
        {link ? <a className="story-reference" href={link.href} target="_blank" rel="noreferrer" title={story.title}><span className="story-domain">{link.hostname}</span><strong>{story.title}</strong><em>{t('openStory')} ↗</em></a>
          : <div className="story-reference"><span className="story-domain">{t('currentStory')}</span><strong>{story.title}</strong></div>}
        {story.timer && <Timer slug={snapshot.room.slug} timer={story.timer} soundEnabled={snapshot.room.soundEnabled} theme={theme} t={t} onError={onError} />}
      </article>
      {story.status === 'voting' ? (
        <VotingStage snapshot={snapshot} story={story} theme={theme} reactions={reactions} onReact={onReact} t={t} onError={onError} />
      ) : (
        <ResultsStage snapshot={snapshot} story={story} theme={theme} reactions={reactions} onReact={onReact} t={t} onError={onError} />
      )}
    </>
  );
}

function StartStory({ snapshot, t, onSnapshot, onError }: { snapshot: RoomSnapshot; t: TFunction; onSnapshot: (value: RoomSnapshot) => void; onError: (reason: unknown) => void }) {
  const [title, setTitle] = useState('');
  const [duration, setDuration] = useState<number | null>(null);
  const [updatingDeck, setUpdatingDeck] = useState(false);
  return (
    <section className="start-story stage-card">
      <div className="stage-intro"><div className="station-orbit"><TrainArt variant="empty" /></div><div><p className="eyebrow">{t('nextStory')}</p><h2>{t('readyTitle')}</h2><p>{t('readyCopy')}</p></div></div>
      <form onSubmit={async (event) => {
        event.preventDefault();
        try { onSnapshot(await api.startStory(snapshot.room.slug, { title, timerDurationSeconds: duration })); }
        catch (reason) { onError(reason); }
      }}>
        <div className="story-fields"><label className="story-title-field">{t('storyTitle')}<span><i aria-hidden="true">✦</i><input value={title} onChange={(event) => setTitle(event.target.value)} placeholder={t('storyTitlePlaceholder')} required maxLength={2048} /></span></label></div>
        <div className="form-grid story-options"><label>{t('timer')}<select value={duration ?? ''} onChange={(event) => setDuration(event.target.value ? Number(event.target.value) : null)}><option value="">{t('noTimer')}</option><option value="60">1 min</option><option value="120">2 min</option><option value="180">3 min</option><option value="300">5 min</option></select></label><label>{t('deck')}<select value={snapshot.room.defaultDeckKey} onChange={async (event) => {
          const defaultDeckKey = event.target.value as DeckKey;
          const previous = snapshot;
          setUpdatingDeck(true);
          onSnapshot({ ...snapshot, room: { ...snapshot.room, defaultDeckKey } });
          try { await api.updateRoom(snapshot.room.slug, { defaultDeckKey }); }
          catch (reason) { onSnapshot(previous); onError(reason); }
          finally { setUpdatingDeck(false); }
        }} disabled={updatingDeck}><DeckOptions t={t} /></select></label></div>
        <button className="button button-primary button-large launch-button" type="submit" disabled={updatingDeck}><span className="signal-mini" />{t('launchVote')} →</button>
      </form>
    </section>
  );
}

function DeckOptions({ t }: { t: TFunction }) {
  return <><option value="scrum">Scrum</option><option value="fibonacci">Fibonacci</option><option value="powers">1 · 2 · 4 · 8</option><option value="tshirt">T-shirt</option><option value="approval">{t('approvalDeck')}</option></>;
}

function VotingStage({ snapshot, story, theme, reactions, onReact, t, onError }: { snapshot: RoomSnapshot; story: StoryView; theme: RoomTheme; reactions: ReactionView[]; onReact: (targetParticipantId: string, emoji: ReactionEmoji) => void; t: TFunction; onError: (reason: unknown) => void }) {
  const canVote = snapshot.me?.role === 'voter';
  const anyVote = snapshot.participants.some((participant) => participant.hasVoted);
  const onlineVoters = snapshot.participants.filter((participant) => participant.role === 'voter' && participant.online);
  const allVotersHaveVoted = onlineVoters.length > 0 && onlineVoters.every((participant) => participant.hasVoted);
  const [autoRevealCountdown, setAutoRevealCountdown] = useState<number | null>(null);
  useEffect(() => {
    if (!snapshot.room.autoRevealEnabled || !allVotersHaveVoted) {
      setAutoRevealCountdown(null);
      return;
    }
    setAutoRevealCountdown(3);
    const interval = window.setInterval(() => {
      setAutoRevealCountdown((value) => value === null ? null : Math.max(1, value - 1));
    }, 1000);
    const timeout = window.setTimeout(() => {
      setAutoRevealCountdown(null);
      void api.reveal(snapshot.room.slug).catch((reason) => {
        if (!(reason instanceof ApiClientError && ['VOTE_LOCKED', 'NO_ACTIVE_STORY'].includes(reason.code))) onError(reason);
      });
    }, 3000);
    return () => {
      window.clearInterval(interval);
      window.clearTimeout(timeout);
    };
  }, [allVotersHaveVoted, onError, snapshot.room.autoRevealEnabled, snapshot.room.slug, story.id]);
  return (
    <section className="voting-stage stage-card">
      <div className="voting-heading"><div><h2>{t('participantsTitle')}</h2><p>{t('chooseCardCopy')}</p></div><span className="privacy-badge">● {snapshot.participants.filter((participant) => participant.hasVoted).length}/{snapshot.participants.filter((participant) => participant.role === 'voter').length}</span></div>
      {autoRevealCountdown !== null && <div className="auto-reveal-countdown" role="status"><span>{t('autoRevealCountdown')}</span><strong>{autoRevealCountdown}</strong><i /></div>}
      <PokerTable snapshot={snapshot} story={story} theme={theme} revealed={false} reactions={reactions} onReact={onReact} t={t} />
      <div className="estimate-dock">
        <div className="estimate-dock-heading"><h3>{canVote ? t('chooseCard') : t('observerBadge')}</h3>{canVote && snapshot.ownVote && <p className="vote-confirmation">✓ {t('waitingReveal')}</p>}</div>
        {canVote ? <div className="estimate-deck" role="radiogroup" aria-label={t('ariaDeck')}>
          {[...story.deckValues, ABSTAIN_VALUE].map((value, index) => {
            const selected = snapshot.ownVote === value;
            const label = value === ABSTAIN_VALUE ? abstainLabel(theme, t) : voteValueLabel(value, t);
            const approvalVote = story.deckKey === 'approval' && value !== ABSTAIN_VALUE;
            return <button key={value} data-estimate-value={value} className={`estimate-card ${selected ? 'selected' : ''} ${value === ABSTAIN_VALUE ? 'abstain-card' : ''} ${approvalVote ? 'approval-card' : ''}`} style={{ '--card-index': index } as React.CSSProperties} role="radio" aria-checked={selected} type="button" onClick={async () => {
              try {
                await api.vote(snapshot.room.slug, value);
                if (snapshot.room.soundEnabled) playRoomSound('vote', theme);
              } catch (reason) { onError(reason); }
            }}>{approvalVote && <span className="approval-symbol approval-symbol-top" aria-hidden="true">{value === 'yes' ? '👍' : '👎'}</span>}<strong>{label}</strong>{approvalVote && <span className="approval-symbol approval-symbol-bottom" aria-hidden="true">{value === 'yes' ? '👍' : '👎'}</span>}{selected && <small>✓</small>}</button>;
          })}
        </div> : <div className="observer-stage compact-observer"><div className="observer-eye">◉</div><p>{t('observerCopy')}</p></div>}
        <div className="round-controls"><button className="button button-danger-ghost" type="button" onClick={async () => { try { await api.cancelStory(snapshot.room.slug); } catch (reason) { onError(reason); } }}>{t('cancelStory')}</button><span /><button className="button button-reveal" disabled={!anyVote} title={!anyVote ? t('revealEmpty') : ''} type="button" onClick={async () => { try { await api.reveal(snapshot.room.slug); } catch (reason) { onError(reason); } }}><b>◉</b>{t('reveal')}</button></div>
      </div>
    </section>
  );
}

function PokerTable({ snapshot, story, theme, revealed, reactions, onReact, t }: { snapshot: RoomSnapshot; story: StoryView; theme: RoomTheme; revealed: boolean; reactions: ReactionView[]; onReact: (targetParticipantId: string, emoji: ReactionEmoji) => void; t: TFunction }) {
  const votes = new Map((story.revealedVotes ?? []).map((vote) => [vote.participantId, vote]));
  const voters = snapshot.participants.filter((participant) => participant.role === 'voter').length;
  const played = snapshot.participants.filter((participant) => participant.hasVoted).length;
  const approvalSuggestion = revealed && story.deckKey === 'approval' ? story.suggestedValue : null;
  const suggestionLabel = story.suggestedValue
    ? approvalSuggestion
      ? <img src={approvalReactionAsset(approvalSuggestion)} alt={voteValueLabel(approvalSuggestion, t)} />
      : voteValueLabel(story.suggestedValue, t)
    : '—';
  return (
    <div className={`poker-table-shell ${revealed ? 'cards-revealed' : ''}`} aria-label={t('participantsTitle')}>
      <div className="poker-table-felt"><div className="table-center-mark"><small>{revealed ? t('suggestion') : t('votes')}</small><strong className={approvalSuggestion ? `approval-suggestion approval-${approvalSuggestion}` : ''} title={revealed && story.suggestedValue ? voteValueLabel(story.suggestedValue, t) : undefined}>{revealed ? suggestionLabel : `${played}/${voters}`}</strong></div></div>
      {snapshot.participants.map((participant, index) => {
        const angle = (Math.PI * 2 * index / Math.max(snapshot.participants.length, 1)) - Math.PI / 2;
        const isUpperSeat = Math.sin(angle) < -0.15;
        const vote = votes.get(participant.id);
        const isRevealed = revealed && Boolean(vote);
        const approvalVote = story.deckKey === 'approval' && vote && !vote.isAbstention ? vote.value : null;
        const cardFrontValue = participant.role === 'observer'
          ? t('observerCard')
          : vote
            ? vote.isAbstention ? abstainLabel(theme, t) : approvalVote ? approvalResultIcon(approvalVote) : voteValueLabel(vote.value, t)
            : '—';
        const status = participant.role === 'observer' ? t('observerBadge') : vote ? (vote.isAbstention ? abstainLabel(theme, t) : voteValueLabel(vote.value, t)) : participant.hasVoted ? t('voted') : t('thinking');
        const style = {
          '--seat-x': `${50 + Math.cos(angle) * 40}%`,
          '--seat-y': `${50 + Math.sin(angle) * 28}%`,
          '--seat-delay': `${index * 55}ms`
        } as React.CSSProperties;
        return (
          <article className={`poker-seat ${isUpperSeat ? 'upper-seat' : ''} ${participant.online ? '' : 'offline'} ${participant.role === 'observer' ? 'observer-seat' : ''}`} key={participant.id} style={style}>
            <div className={`table-vote-card ${participant.hasVoted ? 'voted' : ''} ${isRevealed ? 'is-revealed' : ''} ${vote?.isAbstention ? 'neutral' : ''}`} aria-label={`${participant.displayName} — ${status}`}>
              <span className="card-inner"><span className="card-back">{participant.role === 'observer' ? t('observerCard') : participant.hasVoted ? '✓' : '?'}</span><span className={`card-front ${approvalVote ? `approval-result approval-${approvalVote}` : ''}`}>{cardFrontValue}</span></span>
            </div>
            <div className="seat-profile"><ReactionTarget participant={participant} meId={snapshot.me?.id ?? null} reactions={reactions} onReact={onReact} size="large" t={t} /><span><strong>{participant.displayName}</strong><small>{status}</small></span></div>
          </article>
        );
      })}
    </div>
  );
}

function ResultsStage({ snapshot, story, theme, reactions, onReact, t, onError }: { snapshot: RoomSnapshot; story: StoryView; theme: RoomTheme; reactions: ReactionView[]; onReact: (targetParticipantId: string, emoji: ReactionEmoji) => void; t: TFunction; onError: (reason: unknown) => void }) {
  const [finalValue, setFinalValue] = useState(story.suggestedValue ? voteValueLabel(story.suggestedValue, t) : '');
  return (
    <section className={`results-stage stage-card ${story.unanimous ? 'unanimous' : ''}`}>
      <div className="results-heading"><div><p className="eyebrow">{t('resultTitle')}</p><h2>{story.unanimous ? t('unanimousTitle') : t('resultTitle')}</h2>{story.unanimous && <p>{t('unanimousCopy')}</p>}</div></div>
      <PokerTable snapshot={snapshot} story={story} theme={theme} revealed reactions={reactions} onReact={onReact} t={t} />
      <form className="finalize-form" onSubmit={async (event) => { event.preventDefault(); try { await api.finalize(snapshot.room.slug, finalValue); } catch (reason) { onError(reason); } }}>
        <label>{t('finalValue')}<input value={finalValue} onChange={(event) => setFinalValue(event.target.value)} placeholder={t('finalValuePlaceholder')} maxLength={32} required /></label>
        <button className="button button-primary button-large" type="submit">{t('validate')} →</button>
      </form>
    </section>
  );
}

function Participants({ snapshot, reactions, onReact, t }: { snapshot: RoomSnapshot; reactions: ReactionView[]; onReact: (targetParticipantId: string, emoji: ReactionEmoji) => void; t: TFunction }) {
  return (
    <section className="side-card participants-card"><div className="side-card-heading"><div><p className="eyebrow">{t('participantsTitle')}</p><h2>{t('participantsTitle')}</h2></div><span className="count-badge">{snapshot.participants.length}</span></div>
      <div className="participant-list">{snapshot.participants.length ? snapshot.participants.map((participant) => <div className={`participant-row ${participant.online ? '' : 'offline'} ${participant.role === 'observer' ? 'is-observer' : ''}`} key={participant.id}><ReactionTarget participant={participant} meId={snapshot.me?.id ?? null} reactions={reactions} onReact={onReact} t={t} /><span className="participant-name"><strong>{participant.displayName}{participant.id === snapshot.me?.id && <em>YOU</em>}</strong><small>{participant.role === 'observer' ? t('observerBadge') : participant.hasVoted ? t('voted') : t('thinking')}</small></span><i className={participant.hasVoted ? 'vote-ready' : ''}>{participant.role === 'observer' ? t('observerCard') : participant.hasVoted ? '✓' : '…'}</i></div>) : <p className="muted">{t('noParticipants')}</p>}</div>
    </section>
  );
}

function ReactionTarget({ participant, meId, reactions, onReact, size = 'medium', t }: {
  participant: ParticipantView;
  meId: string | null;
  reactions: ReactionView[];
  onReact: (targetParticipantId: string, emoji: ReactionEmoji) => void;
  size?: 'medium' | 'large';
  t: TFunction;
}) {
  const [open, setOpen] = useState(false);
  const canReact = participant.id !== meId && participant.online;
  const visibleReactions = reactions.filter((reaction) => reaction.targetParticipantId === participant.id);
  return (
    <span className="reaction-target" onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
    }}>
      {canReact ? <button className="reaction-avatar-button" type="button" aria-label={t('reactTo', { name: participant.displayName })} aria-expanded={open} onClick={() => setOpen((value) => !value)}><Avatar avatar={participant.avatar} avatarImage={participant.avatarImage} size={size} /></button>
        : <Avatar avatar={participant.avatar} avatarImage={participant.avatarImage} size={size} />}
      {open && <span className="reaction-picker" role="menu" aria-label={t('chooseReaction')}>
        {REACTION_EMOJIS.map((emoji) => <button key={emoji} type="button" role="menuitem" aria-label={t('sendReaction', { emoji, name: participant.displayName })} onClick={() => onReact(participant.id, emoji)}>{emoji}</button>)}
      </span>}
      <span className="reaction-burst" aria-hidden="true">{visibleReactions.map((reaction, index) => <i key={reaction.id} style={{ '--reaction-start-x': `${42 + (index % 3) * 13}px`, '--reaction-start-y': `${-76 - (index % 2) * 18}px` } as React.CSSProperties}>{reaction.emoji}</i>)}</span>
    </span>
  );
}

function History({ items, roomTheme, t, locale, onChange, onError }: {
  items: HistoryItem[];
  roomTheme: RoomTheme;
  t: TFunction;
  locale: Locale;
  onChange: (storyId: string | null, archived: boolean) => Promise<void>;
  onError: (reason: unknown) => void;
}) {
  const [showArchived, setShowArchived] = useState(false);
  const [pending, setPending] = useState(false);
  const archivedCount = items.filter((item) => item.archivedAt !== null).length;
  const visibleItems = items.filter((item) => (item.archivedAt !== null) === showArchived);
  const changeArchive = async (storyId: string | null, archived: boolean) => {
    setPending(true);
    try { await onChange(storyId, archived); }
    catch (reason) { onError(reason); }
    finally { setPending(false); }
  };
  return (
    <section className="side-card history-card">
      <div className="side-card-heading"><div><p className="eyebrow">{t('historyCurrent')}</p><h2>{t('history')}</h2></div><span className="count-badge">{items.length}</span></div>
      <div className="history-filters" role="group" aria-label={t('historyView')}>
        <button type="button" aria-pressed={!showArchived} onClick={() => setShowArchived(false)}>{t('historyCurrent')} <span>({items.length - archivedCount})</span></button>
        <button type="button" aria-pressed={showArchived} onClick={() => setShowArchived(true)}>{t('historyArchives')} <span>({archivedCount})</span></button>
      </div>
      {!showArchived && visibleItems.length > 0 && <button className="button button-ghost compact history-archive-all" type="button" disabled={pending} onClick={() => void changeArchive(null, true)}>{t('archiveAllEstimates')}</button>}
      {visibleItems.length ? <div className="history-list">{visibleItems.map((item) => {
        const link = urlInText(item.title);
        return (
          <details key={item.id}>
            <summary><span className="history-route"><i /><span><strong>{item.title}</strong><small>{new Intl.DateTimeFormat(locale, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(item.finalizedAt))}</small></span></span><b>{item.finalValue}</b></summary>
            <div className="history-detail">
              {link && <a href={link.href} target="_blank" rel="noreferrer">{link.hostname} ↗</a>}
              <p><span>{t('suggested')}</span><strong>{item.suggestedValue ? voteValueLabel(item.suggestedValue, t) : '—'}</strong></p>
              <div className="history-votes">{item.votes.map((vote) => <span key={vote.participantId}>{vote.displayName} <b>{vote.isAbstention ? abstainLabel(roomTheme, t) : voteValueLabel(vote.value, t)}</b></span>)}</div>
              <button className="button button-ghost compact history-archive-action" type="button" disabled={pending} aria-label={t(showArchived ? 'restoreEstimateLabel' : 'archiveEstimateLabel', { title: item.title })} onClick={() => void changeArchive(item.id, !showArchived)}>{t(showArchived ? 'restoreEstimate' : 'archiveEstimate')}</button>
            </div>
          </details>
        );
      })}</div> : <p className="muted history-empty">{t(showArchived ? 'noHistoryArchives' : 'noHistory')}</p>}
    </section>
  );
}

function Timer({ slug, timer, soundEnabled, theme, t, onError }: { slug: string; timer: TimerView; soundEnabled: boolean; theme: RoomTheme; t: TFunction; onError: (reason: unknown) => void }) {
  const [remaining, setRemaining] = useState(timer.remainingSeconds);
  const previousRemaining = useRef(timer.remainingSeconds);
  useEffect(() => {
    const update = () => setRemaining(timer.endAt ? Math.max(0, Math.ceil((Date.parse(timer.endAt) - Date.now()) / 1000)) : timer.remainingSeconds);
    update(); const interval = window.setInterval(update, 250); return () => window.clearInterval(interval);
  }, [timer.endAt, timer.remainingSeconds]);
  useEffect(() => {
    if (previousRemaining.current > 0 && remaining === 0 && soundEnabled) playRoomSound('timer-end', theme);
    previousRemaining.current = remaining;
  }, [remaining, soundEnabled, theme]);
  const minutes = Math.floor(remaining / 60).toString().padStart(2, '0');
  const seconds = (remaining % 60).toString().padStart(2, '0');
  return <div className={`timer-block ${remaining === 0 ? 'expired' : ''}`}><div className="timer-face"><small>{remaining === 0 ? t('timerExpired') : t('timer')}</small><strong>{minutes}<i>:</i>{seconds}</strong><span><i style={{ width: `${Math.max(0, Math.min(100, remaining / timer.durationSeconds * 100))}%` }} /></span></div><div className="timer-actions"><button type="button" onClick={() => void api.timer(slug, timer.running ? 'pause' : 'resume').catch(onError)}>{timer.running ? t('timerPause') : remaining === timer.durationSeconds ? t('timerStart') : t('timerResume')}</button><button type="button" onClick={() => void api.timer(slug, 'reset').catch(onError)}>↺</button></div></div>;
}

function Celebration({ theme, t }: { theme: RoomTheme; t: TFunction }) {
  return <div className="celebration" role="status"><div className="confetti">{Array.from({ length: 28 }, (_, index) => <i key={index} style={{ '--confetti-index': index, left: `${(index * 37) % 100}%` } as React.CSSProperties} />)}</div><TrainArt variant="hero" /><div><strong>{t('unanimousTitle')}</strong><span>{t('unanimousCopy')}</span></div><b className="celebration-theme">{theme === 'station' ? '✓' : theme === 'turbo' ? '⚡' : '→'}</b></div>;
}

function urlInText(text: string): URL | null {
  const candidate = text.match(/https?:\/\/[^\s<>"']+/i)?.[0].replace(/[),.;!?]+$/, '');
  if (!candidate) return null;
  try {
    const parsed = new URL(candidate);
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed : null;
  } catch {
    return null;
  }
}

function deckLabel(deck: DeckKey, t: TFunction): string {
  if (deck === 'approval') return t('approvalDeck');
  if (deck === 'tshirt') return 'T-shirt';
  if (deck === 'powers') return '1 · 2 · 4 · 8';
  return deck === 'fibonacci' ? 'Fibonacci' : 'Scrum';
}

function voteValueLabel(value: string, t: TFunction): string {
  if (value === 'yes') return t('voteYes');
  if (value === 'no') return t('voteNo');
  return value;
}

function approvalResultIcon(value: string): string {
  return value === 'yes' ? '👍' : '👎';
}

function approvalReactionAsset(value: string): string {
  return value === 'yes' ? '/reaction-yes.gif' : '/reaction-no.gif';
}

function membershipStorageKey(slug: string): string {
  return `poker-express-membership:${slug}`;
}

const ROOM_THEMES = new Set<RoomTheme>(['classic', 'train', 'station', 'turbo']);

function themeStorageKey(slug: string): string {
  return `poker-express-theme:${slug}`;
}

function readLocalTheme(slug: string): RoomTheme | null {
  try {
    const key = themeStorageKey(slug);
    const value = window.localStorage.getItem(key);
    if (value === null) return null;
    if (ROOM_THEMES.has(value as RoomTheme)) return value as RoomTheme;
    window.localStorage.removeItem(key);
  } catch {
    // A local theme is optional; keep using the server theme when storage is unavailable.
  }
  return null;
}

function storeLocalTheme(slug: string, theme: RoomTheme): void {
  try {
    window.localStorage.setItem(themeStorageKey(slug), theme);
  } catch {
    // The in-memory theme still applies when persistence is unavailable.
  }
}

function abstainLabel(theme: RoomTheme, t: TFunction): string {
  return theme === 'station' ? t('abstainStation') : theme === 'classic' || theme === 'turbo' ? t('abstainTurbo') : t('abstainTrain');
}
