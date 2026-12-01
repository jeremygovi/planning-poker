import { describe, expect, it } from 'vitest';
import { calculateEstimation } from '../src/server/core/estimation.js';
import { DECKS } from '../src/shared/decks.js';

describe('calculateEstimation', () => {
  it('detecte une unanimité avec au moins deux votes', () => {
    expect(calculateEstimation('scrum', ['5', '5', '5'])).toEqual({ suggestion: '5', unanimous: true });
    expect(calculateEstimation('scrum', ['5'])).toEqual({ suggestion: '5', unanimous: false });
  });

  it('propose la valeur la plus fréquente', () => {
    expect(calculateEstimation('fibonacci', ['3', '5', '5', '8'])).toEqual({ suggestion: '5', unanimous: false });
  });

  it('calcule la moyenne lors d’une égalité numérique', () => {
    expect(calculateEstimation('scrum', ['1', '3', '8'])).toEqual({ suggestion: '4', unanimous: false });
    expect(calculateEstimation('scrum', ['½', '1'])).toEqual({ suggestion: '0.75', unanimous: false });
    expect(calculateEstimation('powers', ['2', '2', '8', '8'])).toEqual({ suggestion: '5', unanimous: false });
  });

  it.each([
    [['3', '5'], '5'],
    [['3', '8'], '5'],
    [['5', '8'], '8'],
    [['5', '5', '8', '8'], '8'],
    [['0', '1'], '1'],
    [['0', '89'], '55'],
    [['1', '3', '8'], '5'],
    [['89', '89'], '89']
  ])('propose une carte Fibonacci pour les votes %j', (values, suggestion) => {
    expect(calculateEstimation('fibonacci', values).suggestion).toBe(suggestion);
  });

  it('garde une suggestion Fibonacci pour toutes les paires de cartes', () => {
    for (const left of DECKS.fibonacci.values) {
      for (const right of DECKS.fibonacci.values) {
        expect(DECKS.fibonacci.values).toContain(calculateEstimation('fibonacci', [left, right]).suggestion);
      }
    }
  });

  it('utilise la médiane supérieure pour les tailles T-shirt', () => {
    expect(calculateEstimation('tshirt', ['XS', 'M', 'XXL'])).toEqual({ suggestion: 'M', unanimous: false });
    expect(calculateEstimation('tshirt', ['S', 'XL'])).toEqual({ suggestion: 'XL', unanimous: false });
  });

  it('ne propose rien sans vote exprimé', () => {
    expect(calculateEstimation('scrum', [])).toEqual({ suggestion: null, unanimous: false });
  });
});

