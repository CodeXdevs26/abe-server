import { model, Schema } from 'mongoose'
import { TSettings } from './settings.interface'

const settingsSchema = new Schema<TSettings>(
  {
    terms_conditions: { type: String, default: '' },
    about_us: { type: String, default: '' },
    privacy_policy: { type: String, default: '' },
    broker_monthly_subscription_fee: { type: Number, default: 0 },
    rider_monthly_subscription_fee: { type: Number, default: 0 },
    vendor_monthly_subscription_fee: { type: Number, default: 0 },
  },
  { timestamps: true },
)

const SettingsModel = model<TSettings>('Settings', settingsSchema)
export default SettingsModel
