import { fetchActivityLog } from "../../controllers/activity-log.controller.js";
import { requirePermission } from "../../middleware/middleware.js";
import { fetchDashboardOverview, fetchOccupancyReport, fetchPaymentsReport, fetchReservationsReport, reportFilterOptions } from "../../controllers/report.controller.js";
import { Router } from "express";
import { workspace } from "../../controllers/workspace.controller.js";

const router = Router();
router.get("/print-branding", workspace.getReportBranding);
router.get("/dashboard-overview", requirePermission("dashboard:view"), fetchDashboardOverview);
router.get("/dashboard-revenue", requirePermission("dashboard:view", "dashboard:revenue:view"), fetchDashboardOverview);
router.get("/activity", requirePermission("reports:view:activity"), fetchActivityLog);
router.get("/reservations/filter-options", requirePermission("reports:view:bookings"), reportFilterOptions("reservations"));
router.get("/payments/filter-options", requirePermission("reports:view:payments"), reportFilterOptions("payments"));
router.get("/reservations", requirePermission("reports:view:bookings"), fetchReservationsReport);
router.get("/payments", requirePermission("reports:view:payments"), fetchPaymentsReport);
router.get("/occupancy", requirePermission("reports:view:occupancy"), fetchOccupancyReport);

export { router as reportRouter };
