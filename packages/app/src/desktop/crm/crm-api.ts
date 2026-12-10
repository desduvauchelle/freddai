/** Typed wrapper over the CRM Tauri commands (command name = host method name, camelCase JSON, epoch-ms timestamps). Errors reject with a string. */
import { invoke } from "@tauri-apps/api/core";
import type { Activity, ActivityPatch, Contact, ContactHistory, ContactInput, ContactListItem, GmailMessage, NewActivity } from "./types";

export const crmApi = {
  listContacts: async (args: { query?: string; includeArchived?: boolean } = {}) =>
    (await invoke<{ items: ContactListItem[] }>("crm_list_contacts", args)).items ?? [],
  getContact: (args: { id?: string; email?: string }) => invoke<{ contact: Contact; activities: Activity[] }>("crm_get_contact", args),
  saveContact: (contact: ContactInput) => invoke<Contact>("crm_save_contact", { contact }),
  archiveContact: (id: string, archived: boolean) => invoke<Contact>("crm_archive_contact", { id, archived }),
  deleteContact: (id: string) => invoke<{ deleted: true }>("crm_delete_contact", { id }),
  addActivity: (input: NewActivity) => invoke<Activity>("crm_add_activity", { ...input }),
  updateActivity: (id: string, patch: ActivityPatch) => invoke<Activity>("crm_update_activity", { id, patch }),
  deleteActivity: (id: string) => invoke<{ deleted: true }>("crm_delete_activity", { id }),
  contactHistory: (args: { email: string; account?: string; maxEmails?: number; monthsBack?: number }) => invoke<ContactHistory>("crm_contact_history", args),
  gmailMessage: (account: string, messageId: string) => invoke<GmailMessage>("crm_gmail_message", { account, messageId }),
};
