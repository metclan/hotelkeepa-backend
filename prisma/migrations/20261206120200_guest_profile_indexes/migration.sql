CREATE INDEX `PaymentAllocation_transactionType_transactionId_idx`
ON `PaymentAllocation` (`transactionType`, `transactionId`);

CREATE INDEX `PosOrder_customerId_status_updatedAt_idx`
ON `PosOrder` (`customerId`, `status`, `updatedAt`);
