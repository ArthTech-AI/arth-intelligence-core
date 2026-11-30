import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { GlobalStats } from '../global-stats';
import { ProjectCard } from '../project-card';
afterEach(cleanup);
describe('unknown session cost summaries', () => {
  it('does not display a partial aggregate as measured free spend', () => {
    render(<GlobalStats projects={1} sessionsToday={2} costToday={null} costTotal={null} />);
    expect(screen.getAllByText('Unknown')).toHaveLength(2);
    expect(screen.queryByText('$0.00')).toBeNull();
  });
  it('preserves unknown project cost while displaying measured zero', () => {
    render(<ProjectCard project={{ id: 'p', name: 'Codex project', status: 'idle', sessionsToday: 1, lastActive: null, cost: null, velocity: 0 }} />);
    expect(screen.getByText('Unknown')).toBeTruthy();
    cleanup();
    render(<GlobalStats projects={1} sessionsToday={1} costToday={0} costTotal={0} />);
    expect(screen.getAllByText('$0.00')).toHaveLength(2);
  });
});
