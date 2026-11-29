import { NextResponse } from 'next/server'
import { FIRST_MONTH_TOTAL, MONTHLY_FEE } from '@/lib/regularMonthlyPricing'

export async function GET() {
    return NextResponse.json({
        success: true,
        fees: { admissionFee: FIRST_MONTH_TOTAL, monthlyFee: MONTHLY_FEE }
    })
}
