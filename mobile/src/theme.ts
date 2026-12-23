/**
 * PinGig's look comes from its logo: navy lines and one gold coin.
 * Gold always means money (rewards, paying). Everything you tap is navy.
 */
export const colors = {
  navy: '#012D50',
  navyLight: '#0D4270', // streets and blocks on navy
  navyTint: '#E3ECF4', // quiet buttons, selected backgrounds
  gold: '#F6C111',
  goldTint: '#FDF3CF',
  paper: '#F4F7FA',
  white: '#FFFFFF',
  line: '#D8E1E9',
  inputLine: '#7F93A5',
  text: '#0B2840',
  muted: '#51677B',
  green: '#17714F',
  greenTint: '#DDF1E8',
  red: '#B3261E',
  redTint: '#FBE6E4',
};

/** One family. Custom fonts need a family per weight instead of fontWeight. */
export const fonts = {
  regular: 'Figtree_400Regular',
  semibold: 'Figtree_600SemiBold',
  bold: 'Figtree_800ExtraBold',
};

export const type = {
  title: { fontFamily: fonts.bold, fontSize: 30, lineHeight: 36, color: colors.text },
  heading: { fontFamily: fonts.bold, fontSize: 18, lineHeight: 24, color: colors.text },
  body: { fontFamily: fonts.regular, fontSize: 16, lineHeight: 23, color: colors.text },
  strong: { fontFamily: fonts.semibold, fontSize: 16, lineHeight: 22, color: colors.text },
  small: { fontFamily: fonts.regular, fontSize: 14, lineHeight: 20, color: colors.muted },
} as const;

export const radius = { control: 12, sheet: 24, pill: 999 };
