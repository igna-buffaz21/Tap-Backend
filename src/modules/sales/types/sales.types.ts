import type { Sale } from '../entities/sale.entity';
import type { CreateSaleRecord } from '../sales.repository';

export interface CheckoutQuote {
  sale: CreateSaleRecord;
  amount: string;
  userId: number;
}

export interface LoyaltyCustomerSyncInput {
  external_reference: string;
  name: string | null;
  phone: string | null;
  email: string | null;
}

export type SalesAnalyticsMetric =
  'overview' | 'revenue' | 'top-products' | 'sales-by-hour' | 'checkout-time';

export interface SalesAnalyticsFilter {
  businessId: number;
  allowedBranchIds: number[];
  from: Date;
  to: Date;
  timeZone: string;
  granularity: 'hour' | 'day' | 'month';
}

export interface SalesListQuery {
  period?: string;
  date?: string;
  from?: string;
  to?: string;
  minAmount?: string;
  maxAmount?: string;
  status?: string;
  branchId?: string;
  sortBy?: string;
  order?: string;
}

export interface SalesListFilter {
  from?: Date;
  to?: Date;
  minAmount?: number;
  maxAmount?: number;
  status?: string;
  branchId?: number;
  sortBy?: 'created_at' | 'total_amount';
  order?: 'asc' | 'desc';
}

export interface SaleDetail extends Sale {
  customer_name: string | null;
}
