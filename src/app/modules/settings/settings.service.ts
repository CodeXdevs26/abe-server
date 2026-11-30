import { TSettings } from "./settings.interface";
import SettingsModel from "./settings.model";

const getSettingsData = async () => {
  const settings = await SettingsModel.find();
  return settings;
};

// Any subset of fields can be saved; the document is created on first save
const updateSettingsData = async (payload: Partial<TSettings>) => {
  const result = await SettingsModel.findOneAndUpdate(
    {},
    { $set: payload },
    { new: true, upsert: true, setDefaultsOnInsert: true },
  );
  return result;
};

const settingsServices = {
  getSettingsData,
  updateSettingsData,
};

export default settingsServices;
