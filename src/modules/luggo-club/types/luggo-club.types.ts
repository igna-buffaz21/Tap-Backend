export interface LuggoClubClaim {
  id: string | number;
  external_reference: string;
  status: string;
  qr_data: string;
  expires_at: string;
}

export interface LuggoClubCustomerPoints {
  customer_id: string;
  balance: number;
}

export interface LuggoClubClaimStatusResponse {
  id: string;
  external_reference: string;
  status: 'PENDING' | 'COMPLETED' | 'EXPIRED';
  points_earned: number | null;
  customer: {
    id: string;
    name: string | null;
    phone: string | null;
    email: string | null;
  } | null;
  completed_at: string | null;
}
