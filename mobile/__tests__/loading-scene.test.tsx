import React from 'react';
import { act, render, screen } from '@testing-library/react-native';
import { StartScene, StreetScene } from '../src/components/loading/LoadingScene';
import { LOOP_SECONDS, poseAt } from '../src/components/loading/pose';

jest.mock('react-native-reanimated', () => require('react-native-reanimated/mock'));

describe('Loading scene', () => {
  it('has a sound place for every part at every moment', () => {
    const names = Object.keys(poseAt(0)).sort();
    for (let t = 0; t <= LOOP_SECONDS * 2; t += 1 / 60) {
      const pose = poseAt(t);
      expect(Object.keys(pose).sort()).toEqual(names);
      expect(Object.values(pose).flat().every(Number.isFinite)).toBe(true);
    }
  });

  it('starts over without a jump', () => {
    const end = poseAt(LOOP_SECONDS - 0.001);
    const start = poseAt(LOOP_SECONDS);
    // The street has faded out by then, and nothing else is to be seen but the logo
    for (const pose of [end, start]) for (const name of ['street', 'dog', 'boxBig', 'boxSmall', 'pin20', 'legBack0', 'armFront0', 'leash0', 'eyes']) {
      expect([name, pose[name][5]]).toEqual([name, 0]);
    }
    for (const name of ['handsInFront', 'coin', 'dollar']) {
      start[name].forEach((value, i) => expect(Math.abs(value - end[name][i])).toBeLessThan(0.5));
    }
  });

  it('gets out of the way once the app is ready, wherever it is', () => {
    jest.useFakeTimers();
    render(<StartScene ready={false} />);
    expect(screen.getByLabelText('Starting PinGig')).toBeTruthy();
    screen.rerender(<StartScene ready />);
    act(() => jest.advanceTimersByTime(400));
    expect(screen.toJSON()).toBeNull();
    jest.useRealTimers();
  });

  it('says what is being looked up', () => {
    render(<StreetScene label="Looking for gigs near you" />);
    expect(screen.getByText('Looking for gigs near you')).toBeTruthy();
  });
});
