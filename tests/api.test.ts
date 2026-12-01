import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server/app.js';
import { loadConfig } from '../src/server/config.js';
import type { AvatarKey, JoinRoomResponse, RoomSnapshot, RoomSummary } from '../src/shared/types.js';

let directory: string;
let app: FastifyInstance;

async function login(): Promise<string> {
  const response = await app.inject({ method: 'POST', url: '/api/session' });
  expect(response.statusCode).toBe(200);
  return response.headers['set-cookie']!.split(';', 1)[0];
}

async function createRoom(cookie: string, name = 'Orient Express', defaultDeckKey: 'scrum' | 'fibonacci' | 'powers' | 'tshirt' | 'approval' = 'scrum', theme: 'classic' | 'train' | 'station' | 'turbo' = 'classic'): Promise<RoomSummary> {
  const response = await app.inject({
    method: 'POST', url: '/api/rooms', headers: { cookie },
    payload: { name, theme, defaultDeckKey }
  });
  expect(response.statusCode).toBe(201);
  return response.json() as RoomSummary;
}

async function join(
  cookie: string,
  slug: string,
  displayName: string,
  role: 'voter' | 'observer' = 'voter',
  avatar: AvatarKey = 'train',
  avatarImage: string | null = null
): Promise<JoinRoomResponse> {
  const response = await app.inject({
    method: 'POST', url: `/api/rooms/${slug}/join`, headers: { cookie }, payload: { displayName, role, avatar, avatarImage }
  });
  expect(response.statusCode).toBe(200);
  return response.json() as JoinRoomResponse;
}

async function completeStory(cookie: string, slug: string, title: string): Promise<string> {
  const started = await app.inject({
    method: 'POST', url: `/api/rooms/${slug}/stories`, headers: { cookie }, payload: { title }
  });
  expect(started.statusCode).toBe(201);
  const storyId = (started.json() as RoomSnapshot).story!.id;
  expect((await app.inject({ method: 'PUT', url: `/api/rooms/${slug}/vote`, headers: { cookie }, payload: { value: '8' } })).statusCode).toBe(204);
  expect((await app.inject({ method: 'POST', url: `/api/rooms/${slug}/reveal`, headers: { cookie } })).statusCode).toBe(204);
  expect((await app.inject({ method: 'POST', url: `/api/rooms/${slug}/finalize`, headers: { cookie }, payload: { finalValue: '8' } })).statusCode).toBe(204);
  return storyId;
}

function config() {
  return loadConfig({
    dataDir: directory,
    databasePath: path.join(directory, 'poker-express.db'),
    migrationsDir: path.resolve('migrations'),
    publicDir: path.join(directory, 'missing-public')
  });
}

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'poker-express-test-'));
  app = await buildApp(config());
});

afterEach(async () => {
  await app.close();
  await rm(directory, { recursive: true, force: true });
});

describe('Poker Express API', () => {
  it('révèle et conserve une suggestion Fibonacci malgré un changement du jeu par défaut', async () => {
    const alice = await login();
    const bob = await login();
    const neutral = await login();
    const room = await createRoom(alice, 'Fibonacci', 'fibonacci');
    for (const [cookie, name] of [[alice, 'Alice'], [bob, 'Bob'], [neutral, 'Noa']]) await join(cookie, room.slug, name);
    await app.inject({ method: 'POST', url: `/api/rooms/${room.slug}/stories`, headers: { cookie: alice }, payload: { title: 'FIB-1' } });
    for (const [cookie, value] of [[alice, '3'], [bob, '8'], [neutral, 'abstain']]) {
      await app.inject({ method: 'PUT', url: `/api/rooms/${room.slug}/vote`, headers: { cookie }, payload: { value } });
    }
    await app.inject({ method: 'PATCH', url: `/api/rooms/${room.slug}`, headers: { cookie: alice }, payload: { defaultDeckKey: 'scrum' } });
    expect((await app.inject({ method: 'POST', url: `/api/rooms/${room.slug}/reveal`, headers: { cookie: alice } })).statusCode).toBe(204);
    const revealed = (await app.inject({ method: 'GET', url: `/api/rooms/${room.slug}`, headers: { cookie: alice } })).json() as RoomSnapshot;
    expect(revealed.story).toMatchObject({ deckKey: 'fibonacci', suggestedValue: '5', unanimous: false });
    await app.inject({ method: 'POST', url: `/api/rooms/${room.slug}/finalize`, headers: { cookie: alice }, payload: { finalValue: '5' } });
    const completed = (await app.inject({ method: 'GET', url: `/api/rooms/${room.slug}`, headers: { cookie: alice } })).json() as RoomSnapshot;
    expect(completed.history[0]).toMatchObject({ deckKey: 'fibonacci', suggestedValue: '5', finalValue: '5', archivedAt: null });
  });

  it('archive et restaure sans perdre les détails, en contrôlant la salle et les droits', async () => {
    const alice = await login();
    const observer = await login();
    const outsider = await login();
    const room = await createRoom(alice);
    await join(alice, room.slug, 'Alice');
    await join(observer, room.slug, 'Noa', 'observer');
    const storyId = await completeStory(alice, room.slug, 'ARCH-1');
    const endpoint = `/api/rooms/${room.slug}/history/${storyId}`;
    const original = (await app.inject({ method: 'GET', url: `/api/rooms/${room.slug}`, headers: { cookie: alice } })).json() as RoomSnapshot;
    expect((await app.inject({ method: 'PATCH', url: endpoint, payload: { archived: true } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'PATCH', url: endpoint, headers: { cookie: outsider }, payload: { archived: true } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/rooms/${room.slug}/history/archive`, headers: { cookie: outsider } })).statusCode).toBe(403);
    for (const payload of [{ archived: 'invalid' }, { archived: true, extra: true }, {}]) {
      expect((await app.inject({ method: 'PATCH', url: endpoint, headers: { cookie: observer }, payload })).statusCode).toBe(400);
    }
    expect((await app.inject({ method: 'PATCH', url: endpoint, headers: { cookie: observer }, payload: { archived: true } })).statusCode).toBe(204);
    const archived = (await app.inject({ method: 'GET', url: `/api/rooms/${room.slug}`, headers: { cookie: alice } })).json() as RoomSnapshot;
    expect(archived.history[0]).toEqual({ ...original.history[0], archivedAt: expect.any(String) });
    expect((await app.inject({ method: 'GET', url: `/api/rooms/${room.slug}/history`, headers: { cookie: alice } })).json()).toEqual(archived.history);
    expect((await app.inject({ method: 'PATCH', url: endpoint, headers: { cookie: observer }, payload: { archived: false } })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: `/api/rooms/${room.slug}/history`, headers: { cookie: alice } })).json()).toEqual(original.history);

    const other = await createRoom(alice, 'Autre salle');
    await join(alice, other.slug, 'Alice');
    const otherStoryId = await completeStory(alice, other.slug, 'Autre estimation');
    expect((await app.inject({ method: 'PATCH', url: `/api/rooms/${other.slug}/history/${storyId}`, headers: { cookie: alice }, payload: { archived: true } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PATCH', url: `/api/rooms/${room.slug}/history/missing`, headers: { cookie: alice }, payload: { archived: true } })).json()).toEqual({ code: 'HISTORY_NOT_FOUND' });

    const active = (await app.inject({ method: 'POST', url: `/api/rooms/${room.slug}/stories`, headers: { cookie: alice }, payload: { title: 'En cours' } })).json() as RoomSnapshot;
    expect((await app.inject({ method: 'PATCH', url: `/api/rooms/${room.slug}/history/${active.story!.id}`, headers: { cookie: alice }, payload: { archived: true } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/rooms/${room.slug}/history/archive`, headers: { cookie: observer } })).statusCode).toBe(204);
    const afterBulk = (await app.inject({ method: 'GET', url: `/api/rooms/${room.slug}`, headers: { cookie: alice } })).json() as RoomSnapshot;
    expect(afterBulk.story).toEqual(active.story);
    expect(afterBulk.history[0].archivedAt).not.toBeNull();
    expect((await app.inject({ method: 'GET', url: `/api/rooms/${other.slug}/history`, headers: { cookie: alice } })).json()).toEqual([expect.objectContaining({ id: otherStoryId, archivedAt: null })]);
  });

  it('garde accessibles plus de cinquante estimations après archivage du carnet', async () => {
    const cookie = await login();
    const room = await createRoom(cookie);
    await join(cookie, room.slug, 'Alice');
    const ids: string[] = [];
    for (let index = 0; index < 52; index++) ids.push(await completeStory(cookie, room.slug, `ARCH-${index}`));
    const archiveUrl = `/api/rooms/${room.slug}/history/archive`;
    expect((await app.inject({ method: 'POST', url: archiveUrl, headers: { cookie } })).statusCode).toBe(204);
    const historyUrl = `/api/rooms/${room.slug}/history`;
    const archived = (await app.inject({ method: 'GET', url: historyUrl, headers: { cookie } })).json() as RoomSnapshot['history'];
    expect(archived).toHaveLength(52);
    expect(archived.every((item) => item.archivedAt !== null && item.votes.length === 1)).toBe(true);
    expect((await app.inject({ method: 'POST', url: archiveUrl, headers: { cookie } })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: historyUrl, headers: { cookie } })).json()).toEqual(archived);
    expect((await app.inject({ method: 'PATCH', url: `/api/rooms/${room.slug}/history/${ids[0]}`, headers: { cookie }, payload: { archived: false } })).statusCode).toBe(204);
    const restored = (await app.inject({ method: 'GET', url: historyUrl, headers: { cookie } })).json() as RoomSnapshot['history'];
    expect(restored.find((item) => item.id === ids[0])).toMatchObject({ title: 'ARCH-0', archivedAt: null, finalValue: '8' });
    expect(restored.filter((item) => item.archivedAt !== null)).toHaveLength(51);
  });

  it('expose un healthcheck, protège les routes et ouvre une session applicative sans secret partagé', async () => {
    expect((await app.inject({ method: 'GET', url: '/health' })).json()).toEqual({ status: 'ok' });
    const anonymousSession = await app.inject({ method: 'GET', url: '/api/session' });
    expect(anonymousSession.statusCode).toBe(200);
    expect(anonymousSession.json()).toEqual({ authenticated: false });
    expect((await app.inject({ method: 'GET', url: '/api/rooms' })).statusCode).toBe(401);
    const cookie = await login();
    expect((await app.inject({ method: 'GET', url: '/api/session', headers: { cookie } })).json()).toEqual({ authenticated: true });
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', headers: { cookie }, payload: { token: 'obsolete' } })).statusCode).toBe(404);
  });

  it('ouvre une session même si un client ajoute un type de contenu à la requête sans payload', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/session',
      headers: { 'content-type': 'application/x-www-form-urlencoded' }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ authenticated: true });
    expect(response.headers['set-cookie']).toContain('poker_express_session=');
  });

  it('permet à chaque participant de piloter la salle, quel que soit son rôle', async () => {
    const creatorCookie = await login();
    const memberCookie = await login();
    const room = await createRoom(creatorCookie);
    expect(room).toMatchObject({
      name: 'Orient Express', theme: 'classic', soundEnabled: true, status: 'active', isMember: false
    });

    const beforeJoining = await app.inject({
      method: 'PATCH', url: `/api/rooms/${room.slug}`, headers: { cookie: creatorCookie }, payload: { theme: 'turbo' }
    });
    expect(beforeJoining.statusCode).toBe(403);
    expect(beforeJoining.json()).toEqual({ code: 'JOIN_REQUIRED' });

    const observer = await join(creatorCookie, room.slug, 'Camille', 'observer', 'robot');
    const member = await join(memberCookie, room.slug, 'Alice', 'voter', 'rocket');
    expect(observer.snapshot.me).toMatchObject({ displayName: 'Camille', avatar: 'robot', role: 'observer' });
    expect(member.snapshot.me).toMatchObject({ displayName: 'Alice', avatar: 'rocket', role: 'voter' });
    expect(observer.snapshot.me).not.toHaveProperty('isAdmin');
    expect(member.snapshot.me).not.toHaveProperty('isAdmin');
    expect(observer.rejoinToken).toHaveLength(43);

    const secondRoom = await createRoom(memberCookie, 'Wagon restaurant');
    await join(memberCookie, secondRoom.slug, 'Alice', 'voter', 'rocket');
    const avatarImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    expect((await app.inject({
      method: 'PATCH', url: '/api/profile', headers: { cookie: memberCookie },
      payload: { displayName: 'Alice Martin', avatar: 'owl', avatarImage }
    })).statusCode).toBe(204);
    const updatedMember = (await app.inject({
      method: 'GET', url: `/api/rooms/${room.slug}`, headers: { cookie: memberCookie }
    })).json() as RoomSnapshot;
    expect(updatedMember.me).toMatchObject({ displayName: 'Alice Martin', avatar: 'owl', avatarImage });
    const updatedInSecondRoom = (await app.inject({
      method: 'GET', url: `/api/rooms/${secondRoom.slug}`, headers: { cookie: memberCookie }
    })).json() as RoomSnapshot;
    expect(updatedInSecondRoom.me).toMatchObject({ displayName: 'Alice Martin', avatar: 'owl', avatarImage });

    const invalidImage = await app.inject({
      method: 'PATCH', url: '/api/profile', headers: { cookie: memberCookie },
      payload: { displayName: 'Alice Martin', avatar: 'owl', avatarImage: 'data:image/png;base64,ZmFrZQ==' }
    });
    expect(invalidImage.statusCode).toBe(400);
    expect(invalidImage.json()).toEqual({ code: 'INVALID_AVATAR_IMAGE' });

    expect((await app.inject({
      method: 'PATCH', url: `/api/rooms/${room.slug}`, headers: { cookie: memberCookie }, payload: { theme: 'station' }
    })).statusCode).toBe(204);
    expect((await app.inject({
      method: 'PATCH', url: `/api/rooms/${room.slug}`, headers: { cookie: creatorCookie }, payload: { theme: 'turbo', soundEnabled: false }
    })).statusCode).toBe(204);

    expect((await app.inject({
      method: 'POST', url: `/api/rooms/${room.slug}/invite-token`, headers: { cookie: creatorCookie }
    })).statusCode).toBe(404);

    const rooms = (await app.inject({ method: 'GET', url: '/api/rooms', headers: { cookie: creatorCookie } })).json() as RoomSummary[];
    expect(rooms.find((item) => item.id === room.id)?.isMember).toBe(true);
  });

  it('conserve les clés historiques et accepte les nouvelles séries d’avatars', async () => {
    const legacyCookie = await login();
    const punkCookie = await login();
    const pixelCookie = await login();
    const room = await createRoom(legacyCookie, 'Wagon avatars');

    const legacy = await join(legacyCookie, room.slug, 'Legacy', 'voter', 'train');
    const punk = await join(punkCookie, room.slug, 'Punk', 'voter', 'punk-fox');
    const pixel = await join(pixelCookie, room.slug, 'Pixel', 'observer', 'alien_pixel');

    expect(legacy.snapshot.me?.avatar).toBe('train');
    expect(punk.snapshot.me?.avatar).toBe('fox_punk');
    expect(pixel.snapshot.me?.avatar).toBe('alien_pixel');
  });

  it('valide les réactions et limite leur fréquence côté serveur', async () => {
    const aliceCookie = await login();
    const bobCookie = await login();
    const room = await createRoom(aliceCookie, 'Wagon réactions');
    const alice = await join(aliceCookie, room.slug, 'Alice');
    const bob = await join(bobCookie, room.slug, 'Bob');

    expect((await app.inject({
      method: 'POST', url: `/api/rooms/${room.slug}/reactions`, headers: { cookie: aliceCookie },
      payload: { targetParticipantId: alice.snapshot.me!.id, emoji: '❤️' }
    })).json()).toEqual({ code: 'REACTION_SELF_TARGET' });

    for (let index = 0; index < 6; index += 1) {
      expect((await app.inject({
        method: 'POST', url: `/api/rooms/${room.slug}/reactions`, headers: { cookie: aliceCookie },
        payload: { targetParticipantId: bob.snapshot.me!.id, emoji: '💩' }
      })).statusCode).toBe(204);
    }
    const limited = await app.inject({
      method: 'POST', url: `/api/rooms/${room.slug}/reactions`, headers: { cookie: aliceCookie },
      payload: { targetParticipantId: bob.snapshot.me!.id, emoji: '🍅' }
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toEqual({ code: 'REACTION_RATE_LIMITED' });
  });

  it('accepte un titre libre et ne divulgue pas les votes avant révélation', async () => {
    const observerCookie = await login();
    const voterOneCookie = await login();
    const voterTwoCookie = await login();
    const room = await createRoom(observerCookie);
    await join(observerCookie, room.slug, 'Camille', 'observer', 'train');
    await join(voterOneCookie, room.slug, 'Alice', 'voter', 'rocket');
    await join(voterTwoCookie, room.slug, 'Bob', 'voter', 'robot');

    const missingTitle = await app.inject({
      method: 'POST', url: `/api/rooms/${room.slug}/stories`, headers: { cookie: observerCookie },
      payload: { title: '   ' }
    });
    expect(missingTitle.statusCode).toBe(400);
    expect(missingTitle.json()).toEqual({ code: 'INVALID_STORY_TITLE' });

    const perStoryDeck = await app.inject({
      method: 'POST', url: `/api/rooms/${room.slug}/stories`, headers: { cookie: observerCookie },
      payload: { title: 'Le jeu appartient à la salle', deckKey: 'fibonacci' }
    });
    expect(perStoryDeck.statusCode).toBe(400);
    expect(perStoryDeck.json()).toEqual({ code: 'INVALID_REQUEST' });

    expect((await app.inject({
      method: 'POST', url: `/api/rooms/${room.slug}/stories`, headers: { cookie: observerCookie },
      payload: { title: 'EXP-42 — simplifier le billet', timerDurationSeconds: 60 }
    })).statusCode).toBe(201);
    expect((await app.inject({ method: 'POST', url: `/api/rooms/${room.slug}/timer`, headers: { cookie: voterOneCookie }, payload: { action: 'resume' } })).statusCode).toBe(204);
    expect((await app.inject({ method: 'PUT', url: `/api/rooms/${room.slug}/vote`, headers: { cookie: voterOneCookie }, payload: { value: '5' } })).statusCode).toBe(204);
    expect((await app.inject({ method: 'PUT', url: `/api/rooms/${room.slug}/vote`, headers: { cookie: voterOneCookie }, payload: { value: '13' } })).statusCode).toBe(204);
    expect((await app.inject({ method: 'PUT', url: `/api/rooms/${room.slug}/vote`, headers: { cookie: voterOneCookie }, payload: { value: '5' } })).statusCode).toBe(204);
    expect((await app.inject({ method: 'PUT', url: `/api/rooms/${room.slug}/vote`, headers: { cookie: voterTwoCookie }, payload: { value: '8' } })).statusCode).toBe(204);
    expect((await app.inject({
      method: 'POST', url: `/api/rooms/${room.slug}/stories`, headers: { cookie: observerCookie }, payload: { title: 'duplicate' }
    })).statusCode).toBe(409);
    const observerVote = await app.inject({ method: 'PUT', url: `/api/rooms/${room.slug}/vote`, headers: { cookie: observerCookie }, payload: { value: '5' } });
    expect(observerVote.statusCode).toBe(403);
    expect(observerVote.json()).toEqual({ code: 'OBSERVER_CANNOT_VOTE' });

    const beforeReveal = (await app.inject({
      method: 'GET', url: `/api/rooms/${room.slug}`, headers: { cookie: observerCookie }
    })).json() as RoomSnapshot;
    expect(beforeReveal.story).toMatchObject({ title: 'EXP-42 — simplifier le billet', deckKey: 'scrum' });
    expect(beforeReveal.story?.revealedVotes).toBeNull();
    expect(beforeReveal.ownVote).toBeNull();
    expect(JSON.stringify(beforeReveal.story)).not.toContain('"value":"5"');
    expect(beforeReveal.participants.filter((participant) => participant.hasVoted)).toHaveLength(2);
    expect(beforeReveal.participants.find((participant) => participant.role === 'observer')).toMatchObject({ hasVoted: false });

    expect((await app.inject({ method: 'POST', url: `/api/rooms/${room.slug}/reveal`, headers: { cookie: voterOneCookie } })).statusCode).toBe(204);
    const revealed = (await app.inject({
      method: 'GET', url: `/api/rooms/${room.slug}`, headers: { cookie: observerCookie }
    })).json() as RoomSnapshot;
    expect(revealed.story).toMatchObject({ status: 'revealed', suggestedValue: '6.5', unanimous: false });
    expect(revealed.story?.revealedVotes?.map((vote) => vote.value)).toEqual(['5', '8']);

    expect((await app.inject({
      method: 'POST', url: `/api/rooms/${room.slug}/finalize`, headers: { cookie: observerCookie }, payload: { finalValue: 'à découper' }
    })).statusCode).toBe(204);
    const completed = (await app.inject({
      method: 'GET', url: `/api/rooms/${room.slug}`, headers: { cookie: voterOneCookie }
    })).json() as RoomSnapshot;
    expect(completed.story).toBeNull();
    expect(completed.history[0]).toMatchObject({
      title: 'EXP-42 — simplifier le billet', finalValue: 'à découper', suggestedValue: '6.5'
    });
    expect(completed.history[0].votes).toHaveLength(2);
  });

  it('ignore la carte neutre pour le consensus et isole les salles', async () => {
    const aliceCookie = await login();
    const bobCookie = await login();
    const first = await createRoom(aliceCookie, 'Premier train', 'fibonacci');
    const second = await createRoom(aliceCookie, 'Deuxième train');
    await join(aliceCookie, first.slug, 'Alice', 'voter', 'rocket');
    await join(bobCookie, first.slug, 'Bob', 'voter', 'robot');
    await app.inject({
      method: 'POST', url: `/api/rooms/${first.slug}/stories`, headers: { cookie: aliceCookie },
      payload: { title: 'Story sans URL' }
    });
    await app.inject({ method: 'PUT', url: `/api/rooms/${first.slug}/vote`, headers: { cookie: aliceCookie }, payload: { value: '3' } });
    await app.inject({ method: 'PUT', url: `/api/rooms/${first.slug}/vote`, headers: { cookie: bobCookie }, payload: { value: 'abstain' } });
    await app.inject({ method: 'POST', url: `/api/rooms/${first.slug}/reveal`, headers: { cookie: aliceCookie } });
    const firstSnapshot = (await app.inject({ method: 'GET', url: `/api/rooms/${first.slug}`, headers: { cookie: aliceCookie } })).json() as RoomSnapshot;
    const secondSnapshot = (await app.inject({ method: 'GET', url: `/api/rooms/${second.slug}`, headers: { cookie: aliceCookie } })).json() as RoomSnapshot;
    expect(firstSnapshot.story).toMatchObject({ suggestedValue: '3', unanimous: false });
    expect(secondSnapshot.story).toBeNull();
  });

  it('autorise un spectateur à révéler et le changement de rôle pendant un vote OUI/NON', async () => {
    const observerCookie = await login();
    const voterCookie = await login();
    const room = await createRoom(observerCookie, 'Décision produit', 'approval');
    await join(observerCookie, room.slug, 'Camille', 'observer');
    await join(voterCookie, room.slug, 'Alice', 'voter');

    expect((await app.inject({
      method: 'PATCH', url: `/api/rooms/${room.slug}`, headers: { cookie: observerCookie },
      payload: { autoRevealEnabled: true }
    })).statusCode).toBe(204);
    await app.inject({
      method: 'POST', url: `/api/rooms/${room.slug}/stories`, headers: { cookie: observerCookie },
      payload: { title: 'Sommes-nous favorables ?' }
    });
    await app.inject({
      method: 'PUT', url: `/api/rooms/${room.slug}/vote`, headers: { cookie: voterCookie },
      payload: { value: 'yes' }
    });

    const observerRole = await app.inject({
      method: 'PATCH', url: `/api/rooms/${room.slug}/role`, headers: { cookie: voterCookie },
      payload: { role: 'observer' }
    });
    expect(observerRole.statusCode).toBe(200);
    expect((observerRole.json() as RoomSnapshot).me).toMatchObject({ role: 'observer', hasVoted: false });

    const voterRole = await app.inject({
      method: 'PATCH', url: `/api/rooms/${room.slug}/role`, headers: { cookie: voterCookie },
      payload: { role: 'voter' }
    });
    expect(voterRole.statusCode).toBe(200);
    await app.inject({
      method: 'PUT', url: `/api/rooms/${room.slug}/vote`, headers: { cookie: voterCookie },
      payload: { value: 'yes' }
    });

    const reveal = await app.inject({
      method: 'POST', url: `/api/rooms/${room.slug}/reveal`, headers: { cookie: observerCookie }
    });
    expect(reveal.statusCode).toBe(204);
    const revealed = (await app.inject({
      method: 'GET', url: `/api/rooms/${room.slug}`, headers: { cookie: observerCookie }
    })).json() as RoomSnapshot;
    expect(revealed.room).toMatchObject({ defaultDeckKey: 'approval', autoRevealEnabled: true });
    expect(revealed.story).toMatchObject({ status: 'revealed', suggestedValue: 'yes' });
  });

  it('archive et restaure une salle sans supprimer ses données', async () => {
    const participantCookie = await login();
    const room = await createRoom(participantCookie);
    await join(participantCookie, room.slug, 'Camille', 'observer', 'train');
    expect((await app.inject({ method: 'POST', url: `/api/rooms/${room.slug}/archive`, headers: { cookie: participantCookie } })).statusCode).toBe(204);
    let rooms = (await app.inject({ method: 'GET', url: '/api/rooms', headers: { cookie: participantCookie } })).json() as RoomSummary[];
    expect(rooms.find((item) => item.id === room.id)).toMatchObject({ status: 'archived', isMember: true });
    expect((await app.inject({ method: 'POST', url: `/api/rooms/${room.slug}/restore`, headers: { cookie: participantCookie } })).statusCode).toBe(204);
    rooms = (await app.inject({ method: 'GET', url: '/api/rooms', headers: { cookie: participantCookie } })).json() as RoomSummary[];
    expect(rooms.find((item) => item.id === room.id)?.status).toBe('active');
  });

  it('restaure après redémarrage l’historique et les droits via le jeton de reprise local', async () => {
    let adminCookie = await login();
    const room = await createRoom(adminCookie, 'Train persistant', 'powers');
    const joined = await join(adminCookie, room.slug, 'Alice', 'voter', 'owl');
    await app.inject({
      method: 'POST', url: `/api/rooms/${room.slug}/stories`, headers: { cookie: adminCookie },
      payload: { title: 'PERSIST-1 — Persistance' }
    });
    await app.inject({ method: 'PUT', url: `/api/rooms/${room.slug}/vote`, headers: { cookie: adminCookie }, payload: { value: '8' } });
    await app.inject({ method: 'POST', url: `/api/rooms/${room.slug}/reveal`, headers: { cookie: adminCookie } });
    await app.inject({
      method: 'POST', url: `/api/rooms/${room.slug}/finalize`, headers: { cookie: adminCookie }, payload: { finalValue: '8' }
    });
    await app.inject({ method: 'POST', url: `/api/rooms/${room.slug}/history/archive`, headers: { cookie: adminCookie } });

    await app.close();
    app = await buildApp(config());
    adminCookie = await login();
    const beforeRejoin = (await app.inject({
      method: 'GET', url: `/api/rooms/${room.slug}`, headers: { cookie: adminCookie }
    })).json() as RoomSnapshot;
    expect(beforeRejoin.me).toBeNull();

    const rejoin = await app.inject({
      method: 'POST', url: `/api/rooms/${room.slug}/rejoin`, headers: { cookie: adminCookie },
      payload: { token: joined.rejoinToken }
    });
    expect(rejoin.statusCode).toBe(200);
    const restored = rejoin.json() as RoomSnapshot;
    expect(restored.me).toMatchObject({ displayName: 'Alice', avatar: 'owl', role: 'voter' });
    expect(restored.me).not.toHaveProperty('isAdmin');
    expect(restored.room.name).toBe('Train persistant');
    expect(restored.history[0]).toMatchObject({ title: 'PERSIST-1 — Persistance', finalValue: '8', suggestedValue: '8' });
    expect(restored.history[0].votes[0]).toMatchObject({ displayName: 'Alice', value: '8' });
    expect(restored.history[0].archivedAt).toEqual(expect.any(String));
    expect((await app.inject({ method: 'PATCH', url: `/api/rooms/${room.slug}/history/${restored.history[0].id}`, headers: { cookie: adminCookie }, payload: { archived: false } })).statusCode).toBe(204);
    expect((await app.inject({
      method: 'PATCH', url: `/api/rooms/${room.slug}`, headers: { cookie: adminCookie }, payload: { soundEnabled: false }
    })).statusCode).toBe(204);
  });
});
