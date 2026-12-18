import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import TelemetryNotice from './TelemetryNotice';

test('distinguishes no reading, stale, partial coverage and recovery', () => {
  jest.useFakeTimers();
  const element = document.createElement('div');
  const root = createRoot(element);
  const previous = global.IS_REACT_ACT_ENVIRONMENT;
  global.IS_REACT_ACT_ENVIRONMENT = true;
  const lastSuccessAt = Date.now() - 15000;
  const render = (freshness, miners = []) => {
    act(() => root.render(<TelemetryNotice stats={{ freshness, miners }} />));
    return element.textContent;
  };
  try {
    expect(render(undefined)).toBe('');
    expect(render({ status: 'unavailable', reason: 'empty', lastSuccessAt: null }))
      .toContain('No measurements yet');
    expect(render({ status: 'stale', reason: 'error', lastSuccessAt })).toContain('15s ago');
    act(() => jest.advanceTimersByTime(2000));
    expect(element.textContent).toContain('17s ago');
    expect(render({ status: 'partial', reason: 'incomplete', missingMiners: 1, lastSuccessAt: Date.now() },
      [{ name: 'alpha', stale: true, lastSeen: new Date(lastSuccessAt).toISOString() }]))
      .toContain('alpha (17s ago)');
    expect(render({ status: 'fresh', lastSuccessAt: Date.now() })).toBe('');
  } finally {
    act(() => root.unmount());
    global.IS_REACT_ACT_ENVIRONMENT = previous;
    jest.useRealTimers();
  }
});
