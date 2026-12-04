ALTER TABLE `Location`
  ADD COLUMN `bookingPrintSettings` JSON NULL,
  ADD COLUMN `salesPrintSettings` JSON NULL,
  ADD COLUMN `reportPrintSettings` JSON NULL;
