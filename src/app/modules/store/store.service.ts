import mongoose from "mongoose";
import { AppError } from "../../classes/appError";
import { StoreModel } from "./store.model";
import VendorModel from "../vendor/vendor.model";

const escapeRegex = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const SORTABLE_FIELDS = ["ratings", "name", "createdAt"];

const getAllStores = async (query: Record<string, any>) => {
  const searchableFields = ["name", "description"];
  const pipelines: any[] = [];

  if (query?.coordinates) {
    const [lng, lat] = String(query.coordinates)
      .replace(/[\[\]\s]/g, "")
      .split(",")
      .map(Number);
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) {
      throw new AppError(400, "coordinates must be \"lng,lat\"");
    }
    const radius = Number(query?.radius);

    pipelines.push({
      $geoNear: {
        near: { type: "Point", coordinates: [lng, lat] },
        key: "location",
        // 5 miles in meters by default
        maxDistance: Number.isFinite(radius) && radius > 0 ? radius : 5 * 1609,
        distanceField: "dist.calculated",
        spherical: true,
      },
    });
  }

  pipelines.push({ $match: { is_deleted: false, is_blocked: { $ne: true } } });

  if (typeof query?.searchTerm === "string" && query.searchTerm.trim()) {
    const term = escapeRegex(query.searchTerm.trim());
    pipelines.push({
      $match: {
        $or: searchableFields.map((field) => ({
          [field]: { $regex: term, $options: "i" },
        })),
      },
    });
  }

  // "-ratings" sorts descending, "ratings" ascending
  if (typeof query?.sort === "string" && query.sort) {
    const descending = query.sort.startsWith("-");
    const field = descending ? query.sort.slice(1) : query.sort;
    if (SORTABLE_FIELDS.includes(field)) {
      pipelines.push({ $sort: { [field]: descending ? -1 : 1, _id: 1 } });
    }
  } else if (!query?.coordinates) {
    pipelines.push({ $sort: { createdAt: -1, _id: 1 } });
  }

  const page = Math.max(1, Math.floor(Number(query?.page)) || 1);
  const limit = Math.floor(Number(query?.limit)) || 0;
  const dataStages: any[] = [];
  if (limit > 0) {
    dataStages.push({ $skip: limit * (page - 1) }, { $limit: limit });
  }

  const [result] = await StoreModel.aggregate([
    ...pipelines,
    { $facet: { data: dataStages, total: [{ $count: "count" }] } },
  ]);
  const total = result?.total?.[0]?.count || 0;

  return {
    data: result?.data || [],
    meta: { total, page, limit: limit || total },
  };
};


const getSingleStore = async (id: string) => {
  if (!mongoose.isValidObjectId(id)) throw new AppError(400, "Invalid store id");
  const result = await StoreModel.findOne({ _id: id, is_deleted: false, is_blocked: false }).populate("categories", "name icon").lean();
  if (!result) return result;

  const vendor = await VendorModel.findOne({
    store: result._id,
    is_deleted: false,
  })
    .select("_id")
    .lean();

  return {
    ...result,
    vendor_id: vendor?._id || null,
  };
}

export const storeServices = {
  getAllStores,
  getSingleStore
}
