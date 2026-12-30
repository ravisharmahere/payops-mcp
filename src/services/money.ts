const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });

/** 1249900 -> "₹12,499.00". For messages only; never parse this back. */
export const formatInr = (minor: number) => inr.format(minor / 100);
