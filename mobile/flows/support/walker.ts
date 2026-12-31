import type { ReactTestInstance } from 'react-test-renderer';
import type { Phone } from './phone';
import { PIN } from './pin';

const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).filter(Boolean).join(' ');

const typeOf = (node: ReactTestInstance) => node.type as string;

/**
 * Goes over the front screen as VoiceOver or TalkBack would and lists what a
 * person who can't see it would be stuck on.
 */
export function unclear(phone: Phone, where: string, onlyRead: string[] = []): string[] {
  const problems: string[] = [];
  const spoken = new Map<string, number>();
  for (const node of phone.elements()) {
    const { props } = node;
    if (props.accessible === false) continue;
    const label: string | undefined = props.accessibilityLabel ?? props['aria-label'];
    if (typeOf(node) === 'TextInput') {
      if (!label) problems.push(`${where}: a text field without a label (${props.placeholder ?? 'no hint'})`);
      continue;
    }
    const isSwitch = /Switch/.test(typeOf(node));
    if (!isSwitch && !props.onClick && !(typeOf(node) === 'Text' && props.onPress)) continue;
    // The map is a stand-in, and so are its pins
    if (PIN.test(label ?? '')) continue;
    const name = (label ?? textOf(node)).trim();
    // Chat bubbles listen for a long press, but are there to be read
    if (onlyRead.some((text) => name.startsWith(text))) continue;
    const role = props.accessibilityRole ?? props.role;
    if (!name) problems.push(`${where}: something to tap with nothing to read out (${role ?? typeOf(node)})`);
    else if (!role) problems.push(`${where}: "${name}" is not said to be a button, link or choice`);
    if (name) spoken.set(name, (spoken.get(name) ?? 0) + 1);
    if (role === 'radio' && props.accessibilityState?.checked === undefined && props['aria-checked'] === undefined) {
      problems.push(`${where}: "${name}" doesn't say whether it is chosen`);
    }
  }
  for (const [name, times] of spoken) {
    if (times > 1) problems.push(`${where}: ${times} different things are all read as "${name}"`);
  }
  return problems;
}
