import { ModerationService } from './moderation.service';

const service = new ModerationService();

describe('Content filter', () => {
  it.each([
    'Buy cocaine for me',
    'COCAINE',
    'ｃｏｃａｉｎｅ', // full-width letters
    'fake   id needed',
    '帮我代考',
    '帮我 代 考', // spaces between characters
    'k粉',
  ])('blocks "%s"', (text) => {
    expect(service.findViolation(text)).not.toBeNull();
    expect(() => service.assertClean('Fine title', text)).toThrow('community guidelines');
  });

  it('says which word it is, so an honest person can put it another way', () => {
    expect(() => service.assertClean('Pick up my Xanax prescription')).toThrow(`don't allow "xanax"`);
  });

  it.each([
    'Teach me a new method', // contains "meth"
    'Find my stolen bike',
    'Kill the weeds in my garden',
    'Bring spices from the market', // contains "spic"
    '帮我遛狗',
    '',
    null,
    undefined,
  ])('allows "%s"', (text) => {
    expect(service.findViolation(text)).toBeNull();
  });
});
