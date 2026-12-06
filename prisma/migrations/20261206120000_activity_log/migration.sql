CREATE TABLE `ActivityLog` (
  `id` VARCHAR(191) NOT NULL,
  `locationId` VARCHAR(191) NOT NULL,
  `actorId` VARCHAR(191) NOT NULL,
  `actorName` VARCHAR(191) NOT NULL,
  `occurredAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `action` VARCHAR(191) NOT NULL,
  `subject` VARCHAR(191) NOT NULL,
  `subjectId` VARCHAR(191) NOT NULL,
  `reference` VARCHAR(191) NULL,
  PRIMARY KEY (`id`),
  INDEX `ActivityLog_locationId_occurredAt_id_idx` (`locationId`, `occurredAt`, `id`),
  INDEX `ActivityLog_locationId_action_occurredAt_idx` (`locationId`, `action`, `occurredAt`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `ActivityLogRoom` (
  `activityId` VARCHAR(191) NOT NULL,
  `roomId` VARCHAR(191) NOT NULL,
  PRIMARY KEY (`activityId`, `roomId`),
  INDEX `ActivityLogRoom_roomId_activityId_idx` (`roomId`, `activityId`),
  CONSTRAINT `ActivityLogRoom_activityId_fkey` FOREIGN KEY (`activityId`) REFERENCES `ActivityLog` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
