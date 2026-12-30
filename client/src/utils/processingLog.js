// Access is decided by the server (server/utils/processingLogAccess.js) and sent with the signed-in user:
// 'all' = Kripa and Rojisha, 'own' = processing team (their clients only), null = no access.
export const canAccessProcessingLog = (user) => !!user?.processing_log_access;
export const seesWholeProcessingLog = (user) => user?.processing_log_access === 'all';

export const CONTACT_TYPES = ['Talked to client', 'No answer', 'Message sent', 'Email sent', 'Documents received'];

// Suggestions only — the team can type any stage
export const DEFAULT_STAGES = [
  'Agreement Pending',
  'Service Agreement Submitted',
  'Payment Pending',
  'Documents Collection',
  'Handed Over to Australia',
  'Completed',
];
