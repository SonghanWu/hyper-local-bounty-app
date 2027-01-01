import { Alert, Platform } from 'react-native';
import { alertsOneAtATime, alertsWaiting, dropAlerts, keyedAlert } from '../src/utils/alerts';

const raised = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
Platform.OS = 'android';
alertsOneAtATime();

const say = (message: string, lasting = false) => keyedAlert('Gig updated', message, { key: 'gig:1', lasting });
const onScreen = () => raised.mock.lastCall![1];
const read = () => raised.mock.lastCall![2]![0].onPress!();
const all = () => {
  const seen = [onScreen()];
  while (alertsWaiting().length) {
    read();
    seen.push(onScreen());
  }
  read();
  return seen;
};

test('newer news about the same thing takes the place of the older, on screen or waiting', () => {
  say('Accepted');
  say('Dropped out');
  expect(all()).toEqual(['Dropped out']);

  Alert.alert('Other');
  say('Accepted');
  say('Dropped out');
  keyedAlert('Gig updated', 'Another gig', { key: 'gig:2' });
  expect(alertsWaiting().map((a) => a.message)).toEqual(['Dropped out', 'Another gig']);
  all();
});

test('how a gig ended is read even when there is newer', () => {
  Alert.alert('First');
  say('Finished: confirm it');
  say('You were paid', true);
  say('Something later');
  dropAlerts('gig:1');
  expect(alertsWaiting().map((a) => a.message)).toEqual(['You were paid']);
  all();
  say('Refunded', true);
  say('Something later');
  expect(all()).toEqual(['Refunded', 'Something later']);
});
