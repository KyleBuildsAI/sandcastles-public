declare module "imapflow" {
  interface ImapFlowOptions {
    host: string;
    port: number;
    secure: boolean;
    auth: { user: string; pass: string };
    logger?: boolean | object;
  }

  interface MailboxLock {
    release(): void;
  }

  interface FetchMessageObject {
    uid: number;
    envelope: {
      from?: Array<{ name?: string; address?: string }>;
      to?: Array<{ name?: string; address?: string }>;
      subject?: string;
      date?: Date;
      messageId?: string;
    };
    source?: Buffer;
  }

  class ImapFlow {
    constructor(options: ImapFlowOptions);
    connect(): Promise<void>;
    logout(): Promise<void>;
    getMailboxLock(mailbox: string): Promise<MailboxLock>;
    search(query: Record<string, unknown>, options?: { uid?: boolean }): Promise<number[]>;
    fetch(uids: number[] | Set<number>, fields: Record<string, boolean>, options?: { uid?: boolean }): AsyncIterable<FetchMessageObject>;
    fetchOne(uid: number, fields: Record<string, boolean>, options?: { uid?: boolean }): Promise<FetchMessageObject>;
  }
}
