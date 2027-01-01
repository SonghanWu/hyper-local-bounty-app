/** The gig whose chat is on screen, where new messages need no notification. */
export const openChat = {
  orderId: '',
  /** Told of one that was not shown, in case the live connection did not bring it. */
  missed: undefined as undefined | (() => void),
};
