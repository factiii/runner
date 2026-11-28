// A board's list found by its name, for code that must place a card on a
// list without knowing its id (Intelipedia's request composer, which looks up
// the request board's "To Do" when no list id is configured; .specs/intelipedia.md
// "Request").

/** The list new requests go to when no list id is set. */
export const TODO_LIST_NAME = 'To Do';

/** Names compared as people read them: case, spacing and a dash or not
 *  ("To Do", "todo", "To-do") are the same list. */
const listKey = (name: string): string =>
  name.toLowerCase().replace(/[\s_-]+/g, '');

/** The id of the first list (in board order) named `name`, or null. */
export const findListByName = (
  lists: readonly { id: number; name: string }[],
  name: string
): number | null => {
  const want = listKey(name);
  return lists.find((list) => listKey(list.name) === want)?.id ?? null;
};
