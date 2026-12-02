/**
 * Slash commands of the chat composer: which draft opens the list, and which commands a query
 * keeps. The panel decides what each command does; this only names and filters them.
 */
import type { ComponentType } from 'react';

export interface ChatCommand {
  /** What the user types after the slash, such as `hint`. Lower-case ASCII. */
  id: string;
  /** Display name in the interface language. */
  label: string;
  /** The question the command asks, shown in full where there is room for it. */
  text?: string;
  /** Other words that find the command, such as its name in the other interface language. */
  keywords?: string;
  icon: ComponentType<{ size?: number; 'aria-hidden'?: boolean | 'true' | 'false' }>;
  /** Listed but not runnable right now, for example while an answer is streaming. */
  disabled?: boolean;
  run(): void;
}

/**
 * The text after the slash when a draft is a command being typed, otherwise `null`. A command is
 * one word on one line, so a question that merely starts with a slash, such as a path, is sent
 * as written once it contains a space.
 */
export function commandQuery(draft: string): string | null {
  return /^\/\S{0,40}$/u.test(draft) ? draft.slice(1).toLowerCase() : null;
}

/**
 * Commands a query keeps, in their given order with ID prefix matches first. An empty query
 * keeps all of them.
 */
export function matchCommands<T extends Pick<ChatCommand, 'id' | 'label' | 'keywords'>>(commands: readonly T[], query: string): T[] {
  const text = query.trim().toLowerCase();
  if (!text) return [...commands];
  const prefixed = commands.filter(command => command.id.startsWith(text));
  const related = commands.filter(command => !command.id.startsWith(text)
    && `${command.label} ${command.keywords ?? ''}`.toLowerCase().includes(text));
  return [...prefixed, ...related];
}
