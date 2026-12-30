// Served as the payops://docs/payment-statuses resource, so the agent explains failures
// from our own definitions instead of guessing.
export const PAYMENT_STATUS_GUIDE = `# Payment statuses

| Status | Meaning | Customer charged? |
| --- | --- | --- |
| authorized | Approved by the bank or UPI app, not captured yet | Money is held, not taken |
| captured | Money taken from the customer | Yes |
| failed | Declined or errored; see the failure code | No |
| partially_refunded | Captured, then part of it refunded | Yes, minus the refund |
| refunded | Captured, then refunded in full | No, once the refund lands |

Refunds usually reach the customer in 5 to 7 working days for cards and 1 to 3 for UPI.

# Failure codes

| Code | What happened | What to tell the customer |
| --- | --- | --- |
| card_declined | The issuing bank declined the card | Try another card or ask the bank why |
| insufficient_funds | Not enough balance or credit | Use another payment method |
| expired_card | The card has expired | Use a valid card |
| authentication_failed | 3-D Secure or OTP check failed | Retry and complete the OTP step |
| upi_collect_expired | The UPI request timed out before approval | Retry and approve the request in the UPI app within the time shown |
| upi_pin_incorrect | Wrong UPI PIN | Retry with the right PIN |
| upi_bank_unavailable | The customer's bank was down | Retry in a few minutes or use another method |
| bank_timeout | Net banking did not respond | Retry later |
| wallet_insufficient_balance | Wallet balance too low | Top up or use another method |

A failed payment followed by a captured one for the same order means the customer retried
and paid once. Two captured payments for the same order and amount usually mean a
duplicate charge: refund one of them if the user asks.
`;
