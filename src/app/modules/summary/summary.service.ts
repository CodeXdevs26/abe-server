import { PaymentModel } from "../payment/payment.model";
import UserModel from "../user/user.model";

const getDashboardStats = async () => {
  const totalUsers = await UserModel.countDocuments({
    is_blocked: false,
    is_deleted: false,
  });

  const totalEarnings = await PaymentModel.aggregate([
    {
      // same definition of earnings as the earnings page
      $match: { payment_status: "paid" },
    },
    {
      $group: {
        _id: null,
        total: { $sum: "$amount" },
      },
    },
  ]);

  return {
    totalUsers,
    totalEarnings: totalEarnings[0]?.total || 0,
  };
};

// [Jan 1 of the year, Jan 1 of the next year); defaults to the current year
const getYearRange = (year: number) => {
  const safeYear =
    Number.isInteger(Number(year)) && Number(year) > 1970
      ? Number(year)
      : new Date().getUTCFullYear();
  return {
    start: new Date(Date.UTC(safeYear, 0, 1)),
    end: new Date(Date.UTC(safeYear + 1, 0, 1)),
  };
};

const getUsersOverview = async (year: number) => {
  const { start, end } = getYearRange(year);

  const match: any = {
    createdAt: { $gte: start, $lt: end },
  };

  const result = await UserModel.aggregate([
    { $match: match },
    {
      $group: {
        _id: { $month: "$createdAt" },
        users: { $sum: 1 },
      },
    },
  ]);

  const months = [
    "jan",
    "feb",
    "mar",
    "apr",
    "may",
    "jun",
    "jul",
    "aug",
    "sep",
    "oct",
    "nov",
    "dec",
  ];

  const formatted = months.map((month, index) => {
    const found = result.find((r) => r._id === index + 1);
    return {
      month,
      users: found ? found.users : 0,
    };
  });

  return formatted;
};

const getEarningOverview = async (year: number) => {
  const { start, end } = getYearRange(year);

  const match: any = {
    createdAt: { $gte: start, $lt: end },
    payment_status: "paid", // only real earnings
  };

  const result = await PaymentModel.aggregate([
    { $match: match },
    {
      $group: {
        _id: { $month: "$createdAt" },
        earnings: { $sum: "$amount" },
      },
    },
  ]);

  const months = [
    "jan",
    "feb",
    "mar",
    "apr",
    "may",
    "jun",
    "jul",
    "aug",
    "sep",
    "oct",
    "nov",
    "dec",
  ];

  const formatted = months.map((month, index) => {
    const found = result.find((r) => r._id === index + 1);
    return {
      month,
      earnings: found ? found.earnings : 0,
    };
  });

  return formatted;
};

export const SummaryService = {
  getDashboardStats,
  getUsersOverview,
  getEarningOverview
};
