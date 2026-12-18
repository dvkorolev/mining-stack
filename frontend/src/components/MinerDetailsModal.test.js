import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import MinerDetailsModal from './MinerDetailsModal';
import { fetchMinerHistory } from '../services/api';

jest.mock('../services/api', () => ({ fetchMinerHistory: jest.fn() }));
jest.mock('react-chartjs-2', () => ({
  Line: ({ data }) => <output>{JSON.stringify(data.datasets[0].data)}</output>,
}));

test('the charts tab displays recorded samples, including measured zero, and handles failure', async () => {
  const previous = global.IS_REACT_ACT_ENVIRONMENT;
  global.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement('div'));
  const miner = { name: 'alpha', ip: '192.0.2.1', status: 'online', lastSeen: new Date() };
  const render = timestamp => root.render(
    <MinerDetailsModal open miner={miner} stats={{ timestamp }} onClose={() => {}} />
  );
  try {
    fetchMinerHistory.mockResolvedValueOnce([{ timestamp: 123, hashrate: 0, temperature: 42 }]);
    await act(async () => render(123));
    const tab = [...document.querySelectorAll('[role=tab]')].find(t => t.textContent === 'Charts');
    await act(async () => tab.click());
    expect(fetchMinerHistory).toHaveBeenCalledWith(miner.ip, expect.any(Number), expect.any(AbortSignal));
    const points = [...document.querySelectorAll('output')].map(el => JSON.parse(el.textContent));
    expect(points).toEqual([[{ x: 123, y: 0 }], [{ x: 123, y: 42 }]]);
    fetchMinerHistory.mockRejectedValueOnce(new Error('offline'));
    await act(async () => render(456));
    expect(document.querySelector('output')).toBeNull();
    expect(document.body.textContent).toContain('History could not be loaded');
  } finally {
    act(() => root.unmount());
    global.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
