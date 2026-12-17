export interface OrderReservationInput {
  businessId: number;
  idempotencyKey: string;
  amount: string;
}

export interface MercadoPagoOrder {
  id: string;
  business_id: string;
  mercado_pago_order_id: string | null;
  mercado_pago_payment_id: string | null;
  external_reference: string;
  idempotency_key: string;
  cancel_idempotency_key: string | null;
  requested_amount: string;
  accredited_amount: string;
  currency: string;
  status: string;
  status_detail: string | null;
  payment_method: string | null;
  qr_data: string | null;
  expires_at: Date | null;
  accredited_at: Date | null;
  provider_updated_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface ProviderPayment {
  id: string;
  amount: string;
  paid_amount?: string;
  status: string;
  status_detail: string;
  date_approved?: string;
  reference?: { id?: string };
  reference_id?: string;
  payment_method?: { id?: string; type?: string };
}

// Only the fields used by this integration. API responses are validated at runtime.
export interface ProviderOrder {
  id: string;
  user_id: string | number;
  type: string;
  external_reference: string;
  total_amount: string;
  total_paid_amount?: string;
  currency: string;
  status: string;
  status_detail: string;
  created_date: string;
  expiration_time: string;
  last_updated_date: string;
  config?: { qr?: { external_pos_id?: string; mode?: string } };
  transactions: { payments: ProviderPayment[] };
  type_response?: { qr_data?: string };
}

export interface OrderSnapshot {
  mercado_pago_order_id: string;
  mercado_pago_payment_id: string;
  accredited_amount: string;
  status: string;
  status_detail: string;
  payment_method: string | null;
  qr_data: string | null;
  expires_at: Date;
  accredited_at: Date | null;
  provider_updated_at: Date;
}

export interface OrderPaymentStatus extends Pick<
  MercadoPagoOrder,
  | 'id'
  | 'mercado_pago_order_id'
  | 'requested_amount'
  | 'accredited_amount'
  | 'currency'
  | 'status'
  | 'status_detail'
  | 'expires_at'
  | 'accredited_at'
> {
  sale_id: string | null;
  cart_detected_at: Date | null;
  duration_seconds: number | null;
  internal_payment_id: string | null;
  sale_status: string | null;
  payment_status: string | null;
}
