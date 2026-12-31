import { formSheet } from './formSheet';

/** An answer about a gig, arriving after they have gone on to something else. */
export interface Elsewhere {
  title: string;
  open: () => void;
}

/** Instead of acting from wherever they are: say which gig, and lead back to it. */
export const leadBack = ({ title, open }: Elsewhere, message: string, label = 'Open gig') => ({
  message: `About "${title}": ${message}`,
  buttons: [
    { text: 'Not now', style: 'cancel' as const },
    // Not underneath a form they are filling in
    { text: label, onPress: async () => void ((await formSheet.isInTheWay()) || open()) },
  ],
});
